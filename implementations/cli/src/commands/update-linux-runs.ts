/**
 * The Linux package worker's run file as `cotal update` reads it: one file's reading by the result record's rules (v8 §3 and §9,
 * v8a rules 1 to 12, v8d), the same rules the desktop window's reader applies (`desktop/src-tauri/src/linux_update_record.rs`).
 * Both are graded against the one shared fixture, `installers/linux-update/test/result-cases.json`.
 */

/** A run file's reading: `valid`, refused as `unreadable`, or refused as `unrecognized` for an unknown code (v8 §9). */
export type RunReading = "valid" | "unreadable" | "unrecognized";

/** One run file, as the worker writes it (v8 §3). Every field is required, `null` spelled out. */
export interface RunFile {
  readonly kind: string;
  readonly schema: number;
  readonly run: string;
  readonly mode: string;
  readonly started: number;
  readonly state: string;
  readonly stage: string;
  readonly outcome: string | null;
  readonly code: string | null;
  readonly changed: string;
  readonly installedBefore: string | null;
  readonly candidate: string | null;
  readonly installedAfter: string | null;
  readonly resolvedBy: string | null;
  readonly ended: number | null;
}

const MAX_BYTES = 4096;
const FIELDS = ["kind", "schema", "run", "mode", "started", "state", "stage", "outcome", "code", "changed", "installedBefore", "candidate",
  "installedAfter", "resolvedBy", "ended"] as const;
const CODES = ["opted-out", "held", "unresolved", "unsupported", "network", "metadata", "signature", "install", "busy", "lock-wait", "stopped"];
const ID = /^[0-9a-f]{32}$/;

const oneOf = (word: unknown, words: readonly string[]): boolean => typeof word === "string" && words.includes(word);
const count = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A package version: three parts of one to ten digits, never 0.0.0. */
function version(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const parts = value.split(".");
  return parts.length === 3 && parts.every(part => /^\d{1,10}$/.test(part)) && parts.some(part => /[1-9]/.test(part));
}

/** Each field in its closed set, `run` equal to the file's name, and `outcome` and `ended` set exactly when the run ended. */
function fieldsClosed(file: RunFile, name: string): boolean {
  const ended = file.state === "ended";
  return file.kind === "cotal-linux-package-update-run" && file.schema === 1 && ID.test(file.run) && file.run === name
    && oneOf(file.mode, ["scheduled", "check", "install", "admin-install"])
    && oneOf(file.state, ["waiting", "running", "ended"])
    && oneOf(file.stage, ["lock", "check", "download", "verify", "install"])
    && oneOf(file.changed, ["no", "yes", "maybe"])
    && (file.outcome === null ? !ended : ended && oneOf(file.outcome, ["none", "newer-available", "installed", "refused", "failed", "interrupted"]))
    && count(file.started) && (file.ended === null ? !ended : ended && count(file.ended))
    && (file.code === null || typeof file.code === "string")
    && version(file.installedBefore) && version(file.candidate) && version(file.installedAfter)
    && (file.resolvedBy === null || (typeof file.resolvedBy === "string" && ID.test(file.resolvedBy)));
}

/** What a failed run may say it changed: busy, a lock refusal proven to have changed nothing, is always no; install at install may
 *  be no too, when the worker proved the package manager never started; any other code is maybe at install and no before it. A
 *  check never reaches the install command, so neither changed-no claim is a check's. */
function failedChanged(code: string, stage: string, changed: string, mode: string): boolean {
  // The worker records its own end before stage install, so either word changed nothing, in every mode.
  if (code === "lock-wait" || code === "stopped") return changed === "no";
  if (code === "busy") return changed === "no" && mode !== "check";
  if (code === "install" && stage === "install" && changed === "no") return mode !== "check";
  if (code === "install" && stage === "install") return changed === "maybe";
  return changed === (stage === "install" ? "maybe" : "no");
}

/** The cross-field rules of a run file (v8a rules 1 to 12, with v8d's `metadata` at `verify`). */
function rulesHold(file: RunFile): boolean {
  const { state, stage, changed, code, outcome } = file;
  const maybeAtInstall = changed === (stage === "install" ? "maybe" : "no");
  // 2 and 3.
  const unended = state === "waiting" ? stage === "lock" && changed === "no" : state === "running" ? stage !== "lock" && maybeAtInstall : true;
  // 6.
  const atStage = code === null ? true
    : code === "opted-out" || code === "held" || code === "unresolved" || code === "unsupported" ? stage === "check"
      : code === "network" ? oneOf(stage, ["check", "download"])
        : code === "metadata" ? oneOf(stage, ["check", "download", "verify"])
          : code === "signature" ? oneOf(stage, ["check", "verify"])
            : code === "lock-wait" ? stage === "lock"
              : code === "stopped" ? oneOf(stage, ["lock", "check", "download", "verify"])
                : stage === "install";
  // 4, 5, 7, 8, 9, 11 and 12.
  const byOutcome = outcome === null ? code === null
    : outcome === "refused" ? oneOf(code, ["opted-out", "held", "unresolved"]) && stage === "check" && changed === "no"
      : outcome === "failed" ? code !== null && !oneOf(code, ["opted-out", "held", "unresolved"]) && failedChanged(code, stage, changed, file.mode)
        : outcome === "installed" ? code === null && stage === "install" && changed === "yes" && file.mode !== "check"
          && file.installedAfter !== null && file.installedAfter === file.candidate
          : outcome === "none" || outcome === "newer-available" ? code === null && stage === "check" && changed === "no"
            : outcome === "interrupted" ? code === null && stage === "install" && changed === "maybe"
              : false;
  // 10.
  const resolved = (file.resolvedBy !== null) === (outcome === "interrupted") && file.resolvedBy !== file.run;
  return unended && atStage && byOutcome && resolved;
}

/** A parsed object's reading as a run file named `<run>.json`. */
export function readingOf(value: unknown, run: string): RunReading {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unreadable";
  const keys = Object.keys(value);
  if (keys.length !== FIELDS.length || !FIELDS.every(field => keys.includes(field))) return "unreadable";
  const file = value as RunFile;
  if (!fieldsClosed(file, run)) return "unreadable";
  if (file.code !== null && !CODES.includes(file.code)) return "unrecognized";
  return rulesHold(file) ? "valid" : "unreadable";
}

/** One run file's reading, from its name and its text, as read from `runs/`. */
export function parseRunFile(name: string, text: string): { readonly reading: RunReading } {
  const run = /^([0-9a-f]{32})\.json$/.exec(name)?.[1];
  if (run === undefined || Buffer.byteLength(text, "utf8") > MAX_BYTES) return { reading: "unreadable" };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { reading: "unreadable" }; }
  return { reading: readingOf(value, run) };
}
