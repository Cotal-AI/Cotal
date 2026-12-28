import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { acquireLock, hasDuplicateNames, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { keepPrivateDir } from "./private-dir.js";
import { homeCotalDir } from "./cotal-home.js";
import { CommandFailure } from "./output.js";
import { readLocalRecordSource } from "./local-record-source.js";

/** Shared CLI and daemon update preferences, independent of telemetry. */
export interface UpdateSettings {
  readonly v: 1;
  readonly auto: boolean;
  readonly notify: boolean;
}

type Field = "auto" | "notify";
const FIELDS: readonly Field[] = ["auto", "notify"];
/** A choice the file vouches for, or `unknown` when it cannot. Unknown never grants anything. */
export type UpdateChoice = boolean | "unknown";
/** How the saved file was read. Only `missing` supplies defaults; `unreadable`, `ambiguous` (a repeated name) and
 *  `unsupported` are never written over. */
export type UpdateSettingsFile = "missing" | "valid" | "partial" | "malformed" | "ambiguous" | "unreadable" | "unsupported";
export interface UpdateChoices {
  readonly file: UpdateSettingsFile;
  readonly auto: UpdateChoice;
  readonly notify: UpdateChoice;
}

const SETTINGS = "update-settings.json";
const MARK = "unknown";
const SETTINGS_LIMIT = 8192;
const settingsPath = () => join(homeCotalDir(), SETTINGS);

/** The saved choices, classified without writing. A field named in the `unknown` member is unknown while it is false;
 *  beside true the mark is ignored. A v1 record with one valid boolean keeps it and leaves the other unknown. */
export function readUpdateChoices(): UpdateChoices {
  const read = readSettingsBytes();
  if (read.file !== "bytes") return read.file === "missing" ? { file: "missing", auto: true, notify: true } : unknownChoices("unreadable");
  return classify(read.bytes);
}

/** The preferences in effect: a choice the file cannot vouch for is off. A missing file gives the defaults. */
export function readUpdateSettings(): UpdateSettings {
  return effective(readUpdateChoices());
}

/** Save explicit choices under the settings lock, as one complete v1 record. A chosen field clears its mark; a field
 *  not chosen keeps its known value, or stays off and marked when unknown, or takes the default when there was no
 *  file. Damaged bytes are kept once in a create-only copy first. An unreadable, ambiguous or unsupported file is refused. */
export function writeUpdateChoices(choices: { readonly auto?: boolean; readonly notify?: boolean }): { readonly settings: UpdateSettings; readonly saved: UpdateChoices; readonly backup?: string } {
  if (choices.auto === undefined && choices.notify === undefined) { const saved = readUpdateChoices(); return { settings: effective(saved), saved }; }
  keepPrivateDir(homeCotalDir());
  // A short wait: the hold is one read, at most one copy and one atomic write, and the daemon's event loop waits with it.
  const lock = acquireLock(join(homeCotalDir(), "update-settings.lock"), { label: "update settings", waitMs: 2_000, onTimeout: () => new UpdateSettingsRefusal("busy", "CONFLICT", SETTINGS_BUSY) });
  try {
    const path = settingsPath();
    const read = readSettingsBytes();
    if (read.file === "unreadable") throw unreadableRefusal(read.error);
    const before = read.file === "missing" ? { file: "missing" as const, auto: true, notify: true } : classify(read.bytes);
    if (before.file === "ambiguous") throw new UpdateSettingsRefusal("unreadable", "SCHEMA_INVALID", AMBIGUOUS_SETTINGS, { target: { path } });
    if (before.file === "unsupported") throw new UpdateSettingsRefusal("unsupported", "UNSUPPORTED", UNSUPPORTED_SETTINGS, { target: { path } });
    let backup: string | undefined;
    if (read.file === "bytes" && (before.file === "malformed" || before.file === "partial")) {
      backup = `${path}.corrupt.${randomBytes(8).toString("hex")}`;
      writeSecretFileCreateOnly(backup, read.bytes);
    }
    const record: Record<string, unknown> = { v: 1 };
    const marks: Field[] = [];
    for (const field of FIELDS) {
      const chosen = choices[field];
      record[field] = chosen ?? before[field] === true;
      if (chosen === undefined && before[field] === "unknown") marks.push(field);
    }
    if (marks.length) record[MARK] = marks;
    writeSecretFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
    const saved: UpdateChoices = { file: "valid", auto: choices.auto ?? before.auto, notify: choices.notify ?? before.notify };
    return { settings: effective(saved), saved, ...(backup ? { backup } : {}) };
  } finally {
    lock.release();
  }
}

const SETTINGS_BUSY = "Another Cotal command is saving the update settings, so this choice was not saved.";
const AMBIGUOUS_SETTINGS = "the saved update settings repeat a name, so Cotal cannot tell what they say and did not change them";
const UNSUPPORTED_SETTINGS = "the saved update settings have a version this Cotal does not support, so they were not changed";

/** Which refusal a settings write met, for a surface that names it in its own words. Nothing serializes the reason. */
export class UpdateSettingsRefusal extends CommandFailure {
  constructor(readonly reason: "unreadable" | "unsupported" | "busy", code: "PERMISSION_DENIED" | "SCHEMA_INVALID" | "UNSUPPORTED" | "CONFLICT",
    message: string, opts: ConstructorParameters<typeof CommandFailure>[3] = {}) {
    super("refused", code, message, opts);
  }
}

/** The reader's own refusal, message and remedy kept for the command line. */
function unreadableRefusal(error: unknown): UpdateSettingsRefusal {
  const reader = error instanceof CommandFailure ? error : undefined;
  const code = reader?.code === "SCHEMA_INVALID" ? "SCHEMA_INVALID" : "PERMISSION_DENIED";
  return new UpdateSettingsRefusal("unreadable", code, reader?.message ?? "the saved update settings could not be read, so this choice was not saved",
    { ...(reader?.remedy ? { remedy: reader.remedy } : {}), target: reader?.target ?? { path: settingsPath() }, cause: error });
}

function effective(choices: UpdateChoices): UpdateSettings {
  return { v: 1, auto: choices.auto === true, notify: choices.notify === true };
}

const unknownChoices = (file: UpdateSettingsFile): UpdateChoices => ({ file, auto: "unknown", notify: "unknown" });

/** The file's bytes through the protected reader: no link following, bounded, and on POSIX owned and private. */
function readSettingsBytes(): { readonly file: "missing" } | { readonly file: "bytes"; readonly bytes: Buffer } | { readonly file: "unreadable"; readonly error: unknown } {
  try {
    const bytes = readLocalRecordSource(settingsPath(), SETTINGS_LIMIT, true);
    return bytes === undefined ? { file: "missing" } : { file: "bytes", bytes };
  } catch (error) {
    return { file: "unreadable", error };
  }
}

/** Strict UTF-8 JSON. A repeated name anywhere makes the record ambiguous and wins over every other finding: the duplicate
 *  check stops at the first repeat, so it cannot rule out a repeated version, and it is refused as unreadable, never
 *  attributed to a newer version. A stated version other than 1 is unsupported; a record with no version is malformed.
 *  The cost: a hand-written file with a repeated name is not repaired by an explicit choice. No Cotal writer produces one. */
function classify(bytes: Buffer): UpdateChoices {
  const parsed = parseStrict(bytes);
  if (!parsed) return unknownChoices("malformed");
  const { text, value } = parsed;
  if (!value || typeof value !== "object" || Array.isArray(value)) return unknownChoices("malformed");
  const record = value as Record<string, unknown>;
  if (hasDuplicateNames(text).duplicate) return unknownChoices("ambiguous");
  if (record.v !== undefined && record.v !== 1) return unknownChoices("unsupported");
  if (record.v === undefined) return unknownChoices("malformed");
  const marks = record[MARK];
  if (marks !== undefined && (!Array.isArray(marks) || new Set(marks).size !== marks.length || !marks.every(name => FIELDS.includes(name as Field))))
    return unknownChoices("malformed");
  const marked = (marks ?? []) as Field[];
  const choice = (field: Field): UpdateChoice => typeof record[field] !== "boolean" || record[field] === false && marked.includes(field) ? "unknown" : record[field] as boolean;
  const valid = FIELDS.filter(field => typeof record[field] === "boolean").length;
  if (valid === 0) return unknownChoices("malformed");
  return { file: valid === 2 ? "valid" : "partial", auto: choice("auto"), notify: choice("notify") };
}

function parseStrict(bytes: Buffer): { readonly text: string; readonly value: unknown } | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text, value: JSON.parse(text) };
  } catch { return undefined; }
}
