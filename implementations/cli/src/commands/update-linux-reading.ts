/**
 * What `cotal update` makes of the Linux package worker's run record: a running file against its unit (v8 §9, reconciling), a
 * start against the runs it left (v8 §9, attribution A to I), and a reading's outcome, error code and sentence. Plain functions
 * over plain data, graded against the shared fixture the desktop window answers to.
 */
import type { ErrorCode, Outcome } from "@cotal-ai/workspace";
import type { PointerReading } from "./update-linux-pointer.js";
import { readingOf, type RunFile } from "./update-linux-runs.js";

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
  busy: "Another software update was running, so Cotal didn\u2019t update.",
  unsupported: "The update didn\u2019t start.",
  "lock-wait": "The update didn\u2019t start: the updater\u2019s lock stayed held.",
  stopped: "The update stopped before installing. It didn\u2019t change the installed Cotal.",
};

/** What a check says when it could not finish or its result could not be confirmed. */
export const LINUX_UPDATE_CHECK_INCOMPLETE = "Cotal couldn\u2019t check for updates.";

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

const fileName = (run: string) => `${run}.json`;
const INVOCATION_ID = /^[0-9a-f]{32}$/;
/** systemctl's exit status when the manager answers a start with AccessDenied. */
const EXIT_NOPERMISSION = 4;
const isFile = (value: unknown): value is RunFile => !!value && typeof value === "object" && typeof (value as RunFile).run === "string";

/** Only these states prove that a successfully read unit is no longer running its invocation. */
export const unitStopped = (unit: UnitRead): boolean => !unit.readFailed && (unit.activeState === "failed" || unit.activeState === "inactive");

/** A file that has not ended, against its own mode's unit. The caller must reread the file after the unit answers before drawing
 *  a conclusion about how far the run got. */
export function reconcileRun(file: unknown, unit: unknown): LinuxUpdateReading {
  const run = isFile(file) ? file.run : "";
  const reading = readingOf(file, run);
  if (reading !== "valid") return { reading };
  const own = file as RunFile;
  if (own.state === "ended") throw new Error("reconcileRun reads only a run that has not ended");
  const shown = (unit ?? {}) as UnitRead;
  if (shown.readFailed === true) return { reading: "unknown" };
  if (shown.activeState === "activating" && shown.invocationId === own.run) return { reading: "in-progress" };
  if (shown.invocationId !== own.run || !unitStopped(shown)) return { reading: "unconfirmed" };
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
}

const unconfirmed = (mode?: string): LinuxUpdateResult => ({
  outcome: "unknown", code: "OPERATION_UNKNOWN", message: mode === "check" ? LINUX_UPDATE_CHECK_INCOMPLETE : LINUX_UPDATE_SENTENCES.unconfirmed!,
});
const administratorRemedy = (pointers: LinuxUpdatePointers): string => LINUX_UPDATE_ADMINISTRATOR_REMEDIES[pointers.policy ?? "unknown"];
/**
 * An installed run no last-installed pointer proves (absent, naming another run, broken or unreadable): it may have changed Cotal,
 * so it stays unknown. A broken pointer is a reason the worker pauses on, said as the window says it (paused with automatic
 * installs on, unconfirmed otherwise); an unreadable one claims neither. Both, and only they, name how an administrator installs,
 * which ends the pause if there is one.
 */
const unproven = (pointers: LinuxUpdatePointers): LinuxUpdateResult => {
  const read = pointers.lastInstalled.reading;
  return {
    ...unconfirmed(),
    ...(read === "broken" && pointers.policy === "on" ? { message: LINUX_UPDATE_PAUSED } : {}),
    ...(read === "broken" || read === "unreadable" ? { remedy: administratorRemedy(pointers) } : {}),
  };
};
const withVersion = (sentence: string, version: string | null): string => sentence.replace("{version}", version ?? "");

/**
 * The worker's pointers: absent, naming a run, broken or unreadable. A matching last-installed pointer proves an earlier install
 * only with its valid ended record. The automatic-install setting picks the wording and remedy for paused installs.
 */
export interface LinuxUpdatePointers {
  readonly lastInstall?: PointerReading;
  readonly lastInstalled: PointerReading;
  readonly installedRun?: unknown;
  readonly policy?: "on" | "off" | "unknown";
}

/** No pointer read: as if last-installed.json were absent. */
const NO_POINTERS: LinuxUpdatePointers = { lastInstalled: { reading: "absent" } };

/** A stopped result can claim nothing changed only if the worker has no earlier unresolved install. */
function canReportStopped(pointers: LinuxUpdatePointers): boolean {
  const { lastInstall, lastInstalled, installedRun } = pointers;
  if (lastInstalled.reading === "broken" || lastInstalled.reading === "unreadable") return false;
  if (!lastInstall || lastInstall.reading === "absent") return true;
  return lastInstall.reading === "names" && lastInstalled.reading === "names" && lastInstall.run === lastInstalled.run
    && isFile(installedRun) && readingOf(installedRun, lastInstalled.run) === "valid" && installedRun.outcome === "installed"
    && installedRun.installedBefore !== null && installedRun.installedAfter !== null;
}

/** The result of an ended run file: what it says, unless anything in it could have changed and is not confirmed. */
function resultOfFile(file: RunFile, pointers: LinuxUpdatePointers): LinuxUpdateResult {
  if (readingOf(file, file.run) !== "valid") return unconfirmed(file.mode);
  // Whatever the outcome word, a run that may have changed the installation without proof is unknown.
  if (file.changed === "maybe" || file.state !== "ended") return unconfirmed(file.mode);
  switch (file.outcome) {
    // Only a pointer proves an install, as the window reads it: a run that ended installed with last-installed naming another
    // run, or none, is not proven.
    case "installed": return pointers.lastInstalled.reading === "names" && pointers.lastInstalled.run === file.run
      ? { outcome: "ok", message: withVersion(LINUX_UPDATE_SENTENCES.ready!, file.installedAfter) } : unproven(pointers);
    case "none": return { outcome: "no-op", message: LINUX_UPDATE_SENTENCES.current! };
    case "newer-available": return { outcome: "ok", message: withVersion(LINUX_UPDATE_SENTENCES.available!, file.candidate) };
    case "refused": {
      // A worker policy's refusal before anything changed: automatic updates off, or the package held or pinned.
      const sentence = LINUX_UPDATE_REFUSAL_SENTENCES[file.code ?? ""];
      if (sentence && file.code === "unresolved") return { outcome: "refused", code: "LIFECYCLE_BLOCKED", message: sentence, remedy: administratorRemedy(pointers) };
      return sentence && (file.code === "opted-out" || file.code === "held")
        ? { outcome: "refused", code: "LIFECYCLE_BLOCKED", message: sentence } : unconfirmed(file.mode);
    }
    case "failed": {
      // A check that recorded its own end before it finished never reached an install, so it says only that it couldn't check.
      if (file.mode === "check" && (file.code === "lock-wait" || file.code === "stopped"))
        return { outcome: "failed", code: "OPERATION_FAILED", message: LINUX_UPDATE_CHECK_INCOMPLETE };
      if (file.code === "stopped" && !canReportStopped(pointers)) return unconfirmed(file.mode);
      const sentence = LINUX_UPDATE_FAILURE_SENTENCES[file.code ?? ""];
      return sentence ? { outcome: "failed", code: "OPERATION_FAILED", message: sentence } : unconfirmed(file.mode);
    }
    default: return unconfirmed(file.mode);
  }
}

/** A reading's outcome, error code and sentence. Every reading that proves nothing is unknown, observe only (v8 §9); only a
 *  positive administrator refusal before the start is refused, and anything ambiguous stays unknown. The sentence for an
 *  unknown result uses the run's mode, or the selected unit instance's mode if no file names the run. */
export function resultOf(reading: LinuxUpdateReading, file?: unknown, pointers: LinuxUpdatePointers = NO_POINTERS, runMode?: string): LinuxUpdateResult {
  switch (reading.reading) {
    case "latest-run-of-mode":
    case "joined":
      return isFile(file) && file.run === reading.run ? resultOfFile(file, pointers) : unconfirmed(runMode);
    case "stopped-before-install":
      return canReportStopped(pointers)
        ? { outcome: "failed", code: "OPERATION_FAILED", message: runMode === "check" ? LINUX_UPDATE_CHECK_INCOMPLETE : LINUX_UPDATE_FAILURE_SENTENCES.stopped! }
        : unconfirmed(runMode);
    case "administrator-refused":
      return { outcome: "refused", code: "PERMISSION_DENIED", message: LINUX_UPDATE_REFUSAL_SENTENCES["administrator-refused"]!,
        remedy: LINUX_UPDATE_REFUSAL_REMEDIES["administrator-refused"]! };
    default:
      // unproven, unreadable, unrecognized, unconfirmed, unknown, in-progress, did-not-run.
      return unconfirmed(runMode);
  }
}
