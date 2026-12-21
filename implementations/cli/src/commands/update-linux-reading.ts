/**
 * What `cotal update` makes of the Linux package worker's run record: a running file against its unit (v8 §9, reconciling), a
 * start against the runs it left (v8 §9, attribution A to I), and a reading's outcome, error code and sentence. Plain functions
 * over plain data, graded against the shared fixture the desktop window answers to.
 */
import type { ErrorCode, Outcome } from "@cotal-ai/workspace";
import type { PointerReading } from "./update-linux-pointer.js";
import { parseRunFile, readingOf, type RunFile } from "./update-linux-runs.js";

/** A reading: a fixed word, the run it is about when there is one, and the newest run when several are new. */
export interface LinuxUpdateReading {
  readonly reading: string;
  readonly run?: string;
  readonly newest?: string;
}

/** What systemd answered for a run's own unit: its state and invocation id, or that the read failed. */
export interface UnitRead {
  readonly activeState?: string;
  readonly invocationId?: string;
  readonly readFailed?: boolean;
}

/** One start of a unit: what `runs/` and the unit showed before it, what `runs/` showed after, the start's exit, and polkit's
 *  own word when it positively reported a refusal. */
export interface StartObservation {
  readonly mode: string;
  readonly before: { readonly names: readonly string[]; readonly unit: UnitRead };
  readonly after: { readonly files: readonly unknown[]; readonly unreadableNames?: readonly string[] };
  readonly startExit: number;
  readonly polkit?: string;
}

/** The sentences a person sees for the reading words the entry uses, as the shared cases give them (result record v8c §2). */
export const LINUX_UPDATE_SENTENCES: Readonly<Record<string, string>> = {
  ready: "Cotal {version} is installed.",
  current: "You are up to date.",
  available: "Cotal {version} is available.",
  unconfirmed: "Cotal couldn\u2019t confirm whether the update finished. It may have changed the installed Cotal.",
};

/** The sentence for each failure code a run can end with, as the shared cases give them. */
export const LINUX_UPDATE_FAILURE_SENTENCES: Readonly<Record<string, string | null>> = {
  signature: "Cotal couldn\u2019t verify the update.",
  network: "Cotal couldn\u2019t reach the update service.",
  metadata: "Cotal couldn\u2019t read the update information.",
  install: "Cotal couldn\u2019t install the update.",
  unsupported: "The update didn\u2019t start.",
};

/** The sentence for each refusal: a worker policy's refusal by its code, and an administrator's refusal of a start, as the
 *  shared cases give them. */
export const LINUX_UPDATE_REFUSAL_SENTENCES: Readonly<Record<string, string>> = {
  "opted-out": "Automatic updates are off on this computer. An administrator can approve an update with `cotal update --self`.",
  held: "This computer\u2019s package policy blocked the Cotal update. Ask the administrator to check the package hold or version pin.",
  unresolved: "refused: an earlier update\u2019s result is unconfirmed, so installs are paused until an administrator installs the update",
  "administrator-refused": "the system did not allow this account to start the update",
};

/** The remedy a refusal carries, as the shared cases give it. */
export const LINUX_UPDATE_REFUSAL_REMEDIES: Readonly<Record<string, string>> = {
  "administrator-refused": "no update was started; an administrator can run `cotal update --self`",
};

/** What the window says while installs are paused and automatic installs are on (desktop/src/app-update.ts, LINUX_PAUSED). */
export const LINUX_UPDATE_PAUSED =
  "Automatic updates are paused because Cotal couldn\u2019t confirm whether the last update finished. An administrator can install the update to continue.";

/**
 * How an administrator installs while installs are paused, by the automatic-install setting. With it off, `cotal update --self`
 * already starts the administrator unit. With it on, the update starts the plain unit, which the worker refuses while paused, so
 * the remedy names the unit the window's Install as administrator starts, which the package's polkit rule lets only an
 * administrator start. Unread, the update starts nothing, and the same unit is named.
 */
export const LINUX_UPDATE_ADMINISTRATOR_REMEDIES: Readonly<Record<"on" | "off" | "unknown", string>> = {
  off: "an administrator can install the update with `cotal update --self`",
  on: "an administrator can install the update with `systemctl start cotal-package-update@admin-install.service`",
  unknown: "an administrator can install the update with `systemctl start cotal-package-update@admin-install.service`",
};

/**
 * The note `proven`'s three results carry while installs are paused, under every setting: the result itself is proven, so neither
 * the window's paused sentence (which says automatic updates are paused) nor the unconfirmed one fits it.
 */
export const LINUX_UPDATE_PAUSED_NOTE = "Installs are paused because Cotal couldn\u2019t confirm whether an earlier update finished.";

const fileName = (run: string) => `${run}.json`;
const INVOCATION_ID = /^[0-9a-f]{32}$/;
/** systemctl's exit status when the manager answers a start with AccessDenied. */
const EXIT_NOPERMISSION = 4;
const isFile = (value: unknown): value is RunFile => !!value && typeof value === "object" && typeof (value as RunFile).run === "string";

/**
 * A file that has not ended, against its own mode's unit. Only `activating` with the file's own invocation id is in progress; a
 * read that failed is unknown, never stopped or failed; any other answer is dead, and a dead file is read by how far it got.
 */
export function reconcileRun(file: unknown, unit: unknown): LinuxUpdateReading {
  const run = isFile(file) ? file.run : "";
  const reading = readingOf(file, run);
  if (reading !== "valid") return { reading };
  const own = file as RunFile;
  if (own.state === "ended") throw new Error("reconcileRun reads only a run that has not ended");
  const shown = (unit ?? {}) as UnitRead;
  if (shown.readFailed === true) return { reading: "unknown" };
  if (shown.activeState === "activating" && shown.invocationId === own.run) return { reading: "in-progress" };
  if (own.state === "waiting") return { reading: "did-not-run" };
  return { reading: own.stage === "install" ? "unconfirmed" : "stopped-before-install" };
}

/** The newest of several runs: the latest start, then the latest end, then the greater name, so the choice is the same every time. */
function newestOf(files: readonly RunFile[]): RunFile {
  return [...files].sort((a, b) => a.started - b.started || (a.ended ?? 0) - (b.ended ?? 0) || (a.run < b.run ? -1 : a.run > b.run ? 1 : 0)).at(-1)!;
}

/**
 * Which run a start produced, by name, never by the start's exit alone (v8 §9, A to I). A run another start already had running
 * is followed when it ends (B); one new ended file of the start's own mode is its latest run (A); anything else proves nothing.
 */
export function attributeStart(input: unknown): LinuxUpdateReading {
  const start = input as StartObservation;
  const before = new Set(start.before.names);
  const files = start.after.files.filter(isFile);
  // I: a new file that does not read is that, attributed to nothing.
  const newNames = (start.after.unreadableNames ?? []).filter(name => !before.has(name));
  const newFiles = files.filter(file => !before.has(fileName(file.run)));
  for (const file of newFiles) {
    const reading = readingOf(file, file.run);
    if (reading !== "valid") return { reading };
  }
  if (newNames.length > 0) return { reading: "unreadable" };
  // B: the unit was already running when the start was asked for. Only that invocation's own file, ended and of this mode, is the
  // answer; whether it was listed before the start does not matter. Anything else proves nothing, and never falls through to A or C.
  const unit = start.before.unit;
  if (unit.activeState === "activating") {
    const id = unit.invocationId;
    if (typeof id !== "string" || !INVOCATION_ID.test(id)) return { reading: "unproven" };
    const joined = files.find(file => file.run === id);
    return joined && readingOf(joined, joined.run) === "valid" && joined.state === "ended" && joined.mode === start.mode
      ? { reading: "joined", run: joined.run } : { reading: "unproven" };
  }
  const own = newFiles.filter(file => file.mode === start.mode);
  // A: one new ended file of its own mode. The file wins over the start's exit.
  if (own.length === 1) return own[0]!.state === "ended" ? { reading: "latest-run-of-mode", run: own[0]!.run } : { reading: "unproven" };
  // C: two or more: the newest is shown, attributed to nobody.
  if (own.length > 1) return { reading: "unproven", newest: newestOf(own).run };
  // G: no new file, and polkit positively reported a refusal: its own word, or systemctl's exit 4 (EXIT_NOPERMISSION), which
  // systemctl gives only for an AccessDenied answer to the start (systemctl-util.c translate_bus_error_to_exit_status, in
  // systemd 252, 255 and 259). An answer that needed authentication no one could give, no reply or a timeout is not a refusal (H).
  // A polkit word, when one was observed, decides; systemctl's exit stands in for it only when none was.
  const refused = start.polkit === undefined ? start.startExit === EXIT_NOPERMISSION : start.polkit === "refused";
  if (newFiles.length === 0 && refused) return { reading: "administrator-refused" };
  // F, H, and a new file of another mode only.
  return { reading: "unproven" };
}

/** The outcome, error code and sentence of a reading. */
export interface LinuxUpdateResult {
  readonly outcome: Outcome;
  readonly code?: ErrorCode;
  readonly message: string;
  readonly remedy?: string;
  /** On `proven`'s three results while installs are paused: the note and the administrator remedy, given as one warning. */
  readonly warning?: string;
}

const unconfirmed = (): LinuxUpdateResult => ({ outcome: "unknown", code: "OPERATION_UNKNOWN", message: LINUX_UPDATE_SENTENCES.unconfirmed! });
const administratorRemedy = (pointers: LinuxUpdatePointers): string => LINUX_UPDATE_ADMINISTRATOR_REMEDIES[pointers.policy ?? "unknown"];
/**
 * An installed run no last-installed pointer proves (absent, naming another run, broken or unreadable): it may have changed Cotal,
 * so it stays unknown. While installs are paused (pausedBy) it says so as the window does (paused with automatic installs on,
 * unconfirmed otherwise); an unreadable pointer claims neither. Paused, or with either pointer unreadable, and only then, it names
 * how an administrator installs, which ends the pause if there is one.
 */
const unproven = (pointers: LinuxUpdatePointers): LinuxUpdateResult => {
  const paused = pausedBy(pointers);
  const read = pointers.lastInstalled.reading;
  return {
    ...unconfirmed(),
    ...(paused && pointers.policy === "on" ? { message: LINUX_UPDATE_PAUSED } : {}),
    ...(paused || read === "unreadable" || pointers.lastInstall?.reading === "unreadable" ? { remedy: administratorRemedy(pointers) } : {}),
  };
};
/**
 * Whether installs are paused, by the updater's own rule (package-update, `unresolved`). Either pointer broken is paused. Otherwise
 * last-install names a run B, and a pause is claimed only from a run the updater records as ended: B's run file reads as ended, and
 * last-installed does not name B. While the updater records B as running, or B's file is absent or not a run, nothing is said. The
 * worker records a run ended a moment before it writes last-installed, so a read in that moment claims a pause the next write
 * clears; closing that window is its own change. A pointer the command could not read says nothing either way.
 */
export function pausedBy(pointers: LinuxUpdatePointers): boolean {
  const install = pointers.lastInstall ?? { reading: "absent" }, installed = pointers.lastInstalled;
  if (install.reading === "broken" || installed.reading === "broken") return true;
  if (install.reading !== "names" || pointers.lastInstallRun !== "ended") return false;
  if (installed.reading === "unreadable") return false;
  return !(installed.reading === "names" && installed.run === install.run);
}
/** One of the three results that warn while installs are paused (an install last-installed names, up to date, a newer version
 *  available), with the note and the administrator remedy added then. Refusals and failures are not passed through it. */
const proven = (result: LinuxUpdateResult, pointers: LinuxUpdatePointers): LinuxUpdateResult => pausedBy(pointers)
  ? { ...result, warning: `${LINUX_UPDATE_PAUSED_NOTE} ${capitalized(administratorRemedy(pointers))}.` } : result;
const capitalized = (sentence: string): string => sentence.charAt(0).toUpperCase() + sentence.slice(1);
const withVersion = (sentence: string, version: string | null): string => sentence.replace("{version}", version ?? "");

/**
 * The pointers read with a run: last-installed.json and last-install.json as readPointer read them, each exactly one of naming a
 * run, absent, broken (present but not one exact pointer) or unreadable; when last-install names a run, whether that run's file
 * reads as a run that has ended, one still running, or neither; and the automatic-install setting, which picks the words while
 * installs are paused and the administrator remedy. A missing last-install reads as absent.
 */
export interface LinuxUpdatePointers {
  readonly lastInstalled: PointerReading;
  readonly lastInstall?: PointerReading;
  readonly lastInstallRun?: "ended" | "running" | "none";
  readonly policy?: "on" | "off" | "unknown";
}

/** The reads collectPointers makes: a pointer file by name, and a run's file text by run id, undefined unless it reads whole. */
export interface PointerSource {
  pointer(name: "last-install.json" | "last-installed.json"): PointerReading;
  runText(run: string): string | undefined;
}

/** How many times collectPointers compares one pass with the next before it gives up on the records holding still. */
export const POINTER_ATTEMPTS = 3;

/**
 * Both pointers and the state of the run last-install names, as the records stood at one moment while the command read them. A
 * pass reads last-install, that run's file when it names one, and then last-installed. Passes are read until two in a row agree
 * on all three, and the second is returned. The worker only ever moves each pointer to the run that writes it, a newer run, and a
 * run's file only forward (waiting, then running, then ended), so a record that differed between two agreeing passes would have
 * had to change and change back, which the worker never does. Two agreeing passes therefore held all three at once, at the
 * moment between the end of the first and the start of the second. Comparisons are made up to POINTER_ATTEMPTS times; if no two
 * passes agree, last-install is given as unreadable, with no run, as a record the command could not read, which says nothing
 * about a pause, and last-installed is the last pass's.
 */
export function collectPointers(source: PointerSource): Omit<LinuxUpdatePointers, "policy"> {
  const pass = (): Omit<LinuxUpdatePointers, "policy"> => {
    const lastInstall = source.pointer("last-install.json");
    const lastInstallRun = lastInstall.reading === "names" ? runState(lastInstall.run, source.runText(lastInstall.run)) : undefined;
    return { lastInstall, ...(lastInstallRun === undefined ? {} : { lastInstallRun }), lastInstalled: source.pointer("last-installed.json") };
  };
  let previous = pass();
  for (let attempt = 0; attempt < POINTER_ATTEMPTS; attempt++) {
    const next = pass();
    if (samePass(previous, next)) return next;
    previous = next;
  }
  return { lastInstalled: previous.lastInstalled, lastInstall: { reading: "unreadable" } };
}

/** Whether two passes agree: both pointers the same, and the named run in the same state. */
function samePass(first: Omit<LinuxUpdatePointers, "policy">, second: Omit<LinuxUpdatePointers, "policy">): boolean {
  return samePointer(first.lastInstall!, second.lastInstall!) && samePointer(first.lastInstalled, second.lastInstalled)
    && first.lastInstallRun === second.lastInstallRun;
}

/** Whether two reads of a pointer gave the same answer: the same word, and the same run when they name one. */
function samePointer(first: PointerReading, second: PointerReading): boolean {
  return first.reading === second.reading && (first.reading !== "names" || (second.reading === "names" && first.run === second.run));
}

/** Whether a run's file reads as a valid run that has ended, one still running, or neither (absent, unreadable, or not a run). */
function runState(run: string, text: string | undefined): "ended" | "running" | "none" {
  const name = `${run}.json`;
  if (text === undefined || parseRunFile(name, text).reading !== "valid") return "none";
  const state = (JSON.parse(text) as RunFile).state;
  return state === "ended" ? "ended" : state === "running" || state === "waiting" ? "running" : "none";
}

/** No pointer read: as if last-installed.json were absent. */
const NO_POINTERS: LinuxUpdatePointers = { lastInstalled: { reading: "absent" } };

/** The result of an ended run file: what it says, unless anything in it could have changed and is not confirmed. */
function resultOfFile(file: RunFile, pointers: LinuxUpdatePointers): LinuxUpdateResult {
  if (readingOf(file, file.run) !== "valid") return unconfirmed();
  // Whatever the outcome word, a run that may have changed the installation without proof is unknown.
  if (file.changed === "maybe" || file.state !== "ended") return unconfirmed();
  switch (file.outcome) {
    // Only a pointer proves an install, as the window reads it: a run that ended installed with last-installed naming another
    // run, or none, is not proven.
    case "installed": return pointers.lastInstalled.reading === "names" && pointers.lastInstalled.run === file.run
      ? proven({ outcome: "ok", message: withVersion(LINUX_UPDATE_SENTENCES.ready!, file.installedAfter) }, pointers) : unproven(pointers);
    case "none": return proven({ outcome: "no-op", message: LINUX_UPDATE_SENTENCES.current! }, pointers);
    case "newer-available": return proven({ outcome: "ok", message: withVersion(LINUX_UPDATE_SENTENCES.available!, file.candidate) }, pointers);
    case "refused": {
      // A worker policy's refusal before anything changed: automatic updates off, or the package held or pinned.
      const sentence = LINUX_UPDATE_REFUSAL_SENTENCES[file.code ?? ""];
      if (sentence && file.code === "unresolved") return { outcome: "refused", code: "LIFECYCLE_BLOCKED", message: sentence, remedy: administratorRemedy(pointers) };
      return sentence && (file.code === "opted-out" || file.code === "held")
        ? { outcome: "refused", code: "LIFECYCLE_BLOCKED", message: sentence } : unconfirmed();
    }
    case "failed": {
      const sentence = LINUX_UPDATE_FAILURE_SENTENCES[file.code ?? ""];
      return sentence ? { outcome: "failed", code: "OPERATION_FAILED", message: sentence } : unconfirmed();
    }
    default: return unconfirmed();
  }
}

/** A reading's outcome, error code and sentence. Every reading that proves nothing is unknown, observe only (v8 §9); only a
 *  positive administrator refusal before the start is refused, and anything ambiguous stays unknown. */
export function resultOf(reading: LinuxUpdateReading, file?: unknown, pointers: LinuxUpdatePointers = NO_POINTERS): LinuxUpdateResult {
  switch (reading.reading) {
    case "latest-run-of-mode":
    case "joined":
      return isFile(file) && file.run === reading.run ? resultOfFile(file, pointers) : unconfirmed();
    case "administrator-refused":
      return { outcome: "refused", code: "PERMISSION_DENIED", message: LINUX_UPDATE_REFUSAL_SENTENCES["administrator-refused"]!,
        remedy: LINUX_UPDATE_REFUSAL_REMEDIES["administrator-refused"]! };
    default:
      // unproven, unreadable, unrecognized, unconfirmed, unknown, in-progress, did-not-run, stopped-before-install.
      return unconfirmed();
  }
}
