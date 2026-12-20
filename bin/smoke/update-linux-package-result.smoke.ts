/**
 * Gated through its `ci-suites.d` fragment as `smoke:update-linux-package-result`. Run unprivileged: as root R11 is NOT REACHED.
 *
 * After the entry starts the system updater, it reads the worker's run record and reports it. These cells put that reading to the
 * shared cases the window and the command line both answer to, `desktop/src-tauri/installers/linux-update/test/result-cases.json`,
 * read here as data. The product reads nothing from that file.
 *
 * The result half is two modules of plain functions over plain data, shaped like the cases' `input` and `expect`:
 *   `implementations/cli/src/commands/update-linux-runs.ts`    parseRunFile(name, text) -> { reading }
 *   `implementations/cli/src/commands/update-linux-reading.ts` reconcileRun(file, unit) -> { reading }
 *                                                               attributeStart(input) -> { reading, run?, newest? }
 *                                                               resultOf(reading, file?) -> { outcome, code?, message }
 *                                                               LINUX_UPDATE_SENTENCES, LINUX_UPDATE_FAILURE_SENTENCES
 * They are loaded by path, so the suite typechecks and runs before they exist, and every cell that needs them reads red.
 *
 * Cells:
 *  R1  RED: each `parse` case reads its expected word (valid, unreadable or unrecognized) through parseRunFile;
 *  R2  RED: each `reconcile` case reads its expected word through reconcileRun;
 *  R3  RED: each `attribution` case reads its expected word, run and newest run through attributeStart;
 *  R4  RED: each reading gives exactly its outcome, error code and exit: installed 0, up to date 0, newer available on a check 0,
 *      refused opted-out, held or unresolved 2, a failure that changed nothing 5, anything unproven 3, an administrator's refusal
 *      PERMISSION_DENIED 2; every row's error code is compared exactly, an absent one included;
 *  R5  RED: the entry's sentences for the reading words it uses, its refusal sentences and its refusal remedy equal the shared
 *      cases' `sentences`, `failureSentences`, `refusalSentences` and `refusalRemedies`, word for word;
 *  R6  RED: every well-formed run file with `changed: maybe` is unknown, exit 3, whatever its outcome word;
 *  R10 the entry's unit pick (`update-linux-unit.ts`) equals the shared cases' `installMode` rows, and only the units listed in
 *      `administratorUnits` may prompt. The desktop's Rust is graded against the same rows. NOT REACHED where the shared cases have no
 *      `installMode` rows;
 *  R11 the flag the pick reads, three ways: present picks the administrator unit; positively absent picks the plain install; a
 *      missing state folder, or a flag in a folder the account cannot search, is unknown and picks no unit. NOT REACHED as root,
 *      where no folder is closed to the account.
 *  R12 RED: only a pointer proves an install (the window's rule, linux_update_read.rs): a run that ended installed is reported
 *      installed only when last-installed.json names it. With last-installed still naming the run before it, the reading is
 *      unconfirmed (exit 3), never installed. resultOf gets the pointer it read as a third argument, { lastInstalled: <run id> },
 *      and the same file with a pointer naming it stays installed as a control;
 * A cell whose cases are not in the file in the expected number is NOT REACHED, counts as neither passed nor failed, and makes the
 * suite exit 1. Every printed line is a fixed label or a count: no case content, no path.
 *
 * Run: tsx bin/smoke/update-linux-package-result.smoke.ts
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exitCode, type ErrorCode, type Outcome } from "@cotal-ai/workspace";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const repo = resolve(import.meta.dirname, "../..");
const EXPECTED_CELLS = 9;
const EXPECTED_KINDS: Readonly<Record<string, number>> = { parse: 68, reconcile: 9, attribution: 15 };
let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => { if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); } };
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };

interface Case { readonly name: string; readonly kind: string; readonly input: Record<string, unknown>; readonly expect: Record<string, unknown> }
interface Fixture {
  readonly cases: readonly Case[];
  readonly sentences: Readonly<Record<string, string>>;
  readonly failureSentences: Readonly<Record<string, string | null>>;
  readonly refusalSentences: Readonly<Record<string, string>>;
  readonly refusalRemedies: Readonly<Record<string, string>>;
  readonly installMode?: readonly { readonly policy: string; readonly mode: string | null }[];
  readonly administratorUnits?: readonly string[];
}
interface UnitModule {
  installMode(policy: string): string | undefined;
  installPolicy(stateDirectory: string): string;
  mayPrompt(mode: string): boolean;
}
type Reading = { readonly reading: string; readonly run?: string; readonly newest?: string };
interface RunsModule { parseRunFile(name: string, text: string): Reading }
interface ReadingModule {
  reconcileRun(file: unknown, unit: unknown): Reading;
  attributeStart(input: unknown): Reading;
  resultOf(reading: Reading, file?: unknown, pointers?: { readonly lastInstalled?: string }): { readonly outcome: Outcome; readonly code?: ErrorCode; readonly message: string; readonly remedy?: string };
  readonly LINUX_UPDATE_SENTENCES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_FAILURE_SENTENCES: Readonly<Record<string, string | null>>;
  readonly LINUX_UPDATE_REFUSAL_SENTENCES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_REFUSAL_REMEDIES: Readonly<Record<string, string>>;
}

const names = {
  r1: "each parse case reads its expected word",
  r2: "each reconcile case reads its expected word",
  r3: "each attribution case reads its expected word and run",
  r4: "each reading gives exactly its outcome, error code and exit",
  r5: "the entry's sentences for its reading words equal the shared cases' sentences",
  r6: "every well-formed run file with changed maybe is unknown, exit 3, whatever its outcome word",
  r10: "the entry's unit pick equals the shared installMode rows, and only the administrator units may prompt",
  r11: "the pick reads the flag three ways: present is the administrator unit, absent the plain install, unreadable no unit",
  r12: "an installed run whose last-installed pointer names another run is unconfirmed, never installed",
};

/** A module of the result half, or undefined while it does not exist. The path is built at run time so the suite typechecks without it. */
async function load<T>(file: string): Promise<T | undefined> {
  try { return (await import(new URL(`../../implementations/cli/src/commands/${file}`, import.meta.url).href)) as T; } catch { return undefined; }
}

/** Whether every case of a kind reads as expected, and how many did not. A throw counts as a wrong reading. */
function grade(cases: readonly Case[], read: (input: Record<string, unknown>) => Reading, keys: readonly string[]): number {
  let wrong = 0;
  for (const c of cases) {
    try {
      const got = read(c.input);
      if (keys.some(key => (got as Record<string, unknown>)[key] !== c.expect[key])) wrong++;
    } catch { wrong++; }
  }
  return wrong;
}

const fileOf = (fixture: Fixture, caseName: string): Record<string, unknown> =>
  fixture.cases.find(c => c.name === caseName)!.input.file as Record<string, unknown>;

/** R4's rows: a reading, the file it names (from the shared cases), and the outcome, code and exit it must give. */
function resultRows(fixture: Fixture): readonly { readonly label: string; readonly reading: Reading; readonly file?: Record<string, unknown>; readonly pointers?: { readonly lastInstalled: string }; readonly outcome: Outcome; readonly code?: ErrorCode; readonly exit: number }[] {
  const run = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const own = (caseName: string) => ({ reading: { reading: "latest-run-of-mode", run }, file: fileOf(fixture, caseName) });
  return [
    // Only a pointer proves an install: the installed row carries the last-installed pointer that names its run (R12).
    { label: "installed", ...own("parse: installed"), pointers: { lastInstalled: run }, outcome: "ok", exit: 0 },
    { label: "up_to_date", ...own("parse: up to date"), outcome: "no-op", exit: 0 },
    { label: "newer_available_on_check", ...own("parse: newer available"), outcome: "ok", exit: 0 },
    { label: "refused_opted_out", ...own("parse: refused opted-out"), outcome: "refused", code: "LIFECYCLE_BLOCKED", exit: 2 },
    { label: "refused_held", ...own("parse: refused held"), outcome: "refused", code: "LIFECYCLE_BLOCKED", exit: 2 },
    { label: "refused_unresolved", ...own("parse: refused unresolved"), outcome: "refused", code: "LIFECYCLE_BLOCKED", exit: 2 },
    { label: "failed_changed_nothing", ...own("parse: failed network before install"), outcome: "failed", code: "OPERATION_FAILED", exit: 5 },
    { label: "failed_at_install", ...own("parse: failed install at the install stage"), outcome: "unknown", code: "OPERATION_UNKNOWN", exit: 3 },
    { label: "interrupted", ...own("parse: interrupted, resolved by a later run"), outcome: "unknown", code: "OPERATION_UNKNOWN", exit: 3 },
    { label: "unproven", reading: { reading: "unproven" }, outcome: "unknown", code: "OPERATION_UNKNOWN", exit: 3 },
    { label: "unreadable", reading: { reading: "unreadable" }, outcome: "unknown", code: "OPERATION_UNKNOWN", exit: 3 },
    { label: "unconfirmed", reading: { reading: "unconfirmed" }, outcome: "unknown", code: "OPERATION_UNKNOWN", exit: 3 },
    { label: "administrator_refused", reading: { reading: "administrator-refused" }, outcome: "refused", code: "PERMISSION_DENIED", exit: 2 },
  ];
}

/** The pairs R5 compares: the entry's sentence and the shared cases' sentence, for each reading word the entry uses. */
function sentencePairs(fixture: Fixture, reading: ReadingModule): readonly [string | null | undefined, string | null | undefined][] {
  const words = ["ready", "current", "available", "unconfirmed"];
  const failures = ["signature", "network", "metadata", "install", "unsupported"];
  const refusals = ["opted-out", "held", "unresolved", "administrator-refused"];
  const remedies = ["administrator-refused"];
  return [
    ...words.map(word => [reading.LINUX_UPDATE_SENTENCES?.[word], fixture.sentences[word]] as [string | undefined, string | undefined]),
    ...failures.map(word => [reading.LINUX_UPDATE_FAILURE_SENTENCES?.[word], fixture.failureSentences[word]] as [string | null | undefined, string | null | undefined]),
    ...refusals.map(word => [reading.LINUX_UPDATE_REFUSAL_SENTENCES?.[word], fixture.refusalSentences?.[word]] as [string | undefined, string | undefined]),
    ...remedies.map(word => [reading.LINUX_UPDATE_REFUSAL_REMEDIES?.[word], fixture.refusalRemedies?.[word]] as [string | undefined, string | undefined]),
  ];
}

try {
  const fixture = JSON.parse(readFileSync(resolve(repo, "desktop/src-tauri/installers/linux-update/test/result-cases.json"), "utf8")) as Fixture;
  const ofKind = (kind: string) => fixture.cases.filter(c => c.kind === kind);
  const counted = Object.entries(EXPECTED_KINDS).every(([kind, count]) => ofKind(kind).length === count);
  const runs = await load<RunsModule>("update-linux-runs.js");
  const reading = await load<ReadingModule>("update-linux-reading.js");
  console.log(`  COUNT cases parse=${ofKind("parse").length} reconcile=${ofKind("reconcile").length} attribution=${ofKind("attribution").length} runs_module=${runs ? 1 : 0} reading_module=${reading ? 1 : 0}`);

  if (!counted) for (const name of Object.values(names)) notReached(name, "the shared cases are not in the expected number, so a pass or a failure would be about the file");
  else {
    const r1 = runs ? grade(ofKind("parse"), input => runs.parseRunFile(String(input.name), JSON.stringify(input.file)), ["reading"]) : ofKind("parse").length;
    const r2 = reading ? grade(ofKind("reconcile"), input => reading.reconcileRun(input.file, input.unit), ["reading"]) : ofKind("reconcile").length;
    const r3 = reading ? grade(ofKind("attribution"), input => reading.attributeStart(input), ["reading", "run", "newest"]) : ofKind("attribution").length;
    console.log(`  COUNT wrong parse=${r1} reconcile=${r2} attribution=${r3}`);
    cell(names.r1, r1 === 0);
    cell(names.r2, r2 === 0);
    cell(names.r3, r3 === 0);

    const rows = resultRows(fixture);
    const wrongRows = rows.filter(row => {
      try {
        const got = reading!.resultOf(row.reading, row.file, row.pointers);
        return got.outcome !== row.outcome || got.code !== row.code || exitCode(got.outcome, got.code) !== row.exit;
      } catch { return true; }
    });
    console.log(`  COUNT results rows=${rows.length} wrong=${wrongRows.length}${wrongRows.map(row => ` ${row.label}`).join("")}`);
    cell(names.r4, wrongRows.length === 0);

    const pairs = reading ? sentencePairs(fixture, reading) : [];
    const unequal = reading ? pairs.filter(([mine, shared]) => mine === undefined || mine !== shared).length : -1;
    console.log(`  COUNT sentences compared=${pairs.length} unequal=${unequal}`);
    cell(names.r5, reading !== undefined && unequal === 0);

    const maybes = fixture.cases.filter(c => c.kind === "parse" && c.expect.reading === "valid" && (c.input.file as Record<string, unknown>).changed === "maybe");
    const wrongMaybes = maybes.filter(c => {
      try {
        const got = reading!.resultOf({ reading: "latest-run-of-mode", run: String((c.input.file as Record<string, unknown>).run) }, c.input.file);
        return got.outcome !== "unknown" || got.code !== "OPERATION_UNKNOWN" || exitCode(got.outcome, got.code) !== 3;
      } catch { return true; }
    }).length;
    console.log(`  COUNT changed_maybe files=${maybes.length} wrong=${wrongMaybes}`);
    if (maybes.length === 0) notReached(names.r6, "the shared cases hold no well-formed file with changed maybe");
    else cell(names.r6, wrongMaybes === 0);
  }

  {
    const installed = fileOf(fixture, "parse: installed");
    const run = String(installed.run), other = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const read = (lastInstalled: string | undefined) => {
      try { return reading?.resultOf({ reading: "latest-run-of-mode", run }, installed, lastInstalled === undefined ? {} : { lastInstalled }); } catch { return undefined; }
    };
    const proven = read(run), lagging = read(other), absent = read(undefined);
    const unconfirmed = (got: ReturnType<typeof read>) => got?.outcome === "unknown" && got.code === "OPERATION_UNKNOWN" && exitCode(got.outcome, got.code) === 3
      && got.message === fixture.sentences.unconfirmed;
    console.log(`  COUNT pointer_proof proven_ok=${proven?.outcome === "ok" ? 1 : 0} lagging_unconfirmed=${unconfirmed(lagging) ? 1 : 0} absent_unconfirmed=${unconfirmed(absent) ? 1 : 0}`);
    cell(names.r12, proven?.outcome === "ok" && unconfirmed(lagging) && unconfirmed(absent));
  }

  const unit = await load<UnitModule>("update-linux-unit.js");
  const rows = fixture.installMode ?? [];
  const administrator = fixture.administratorUnits ?? [];
  if (rows.length === 0 || administrator.length === 0) notReached(names.r10, "the shared cases have no installMode rows or administratorUnits");
  else {
    const policies = ["on", "off", "unknown"];
    const covered = policies.every(policy => rows.some(row => row.policy === policy));
    const wrongRows = unit ? rows.filter(row => (unit.installMode(row.policy) ?? null) !== row.mode).length : rows.length;
    const wrongPrompts = unit ? ["check", "install", "admin-install"].filter(mode => unit.mayPrompt(mode) !== administrator.includes(mode)).length : 3;
    console.log(`  COUNT unit_pick rows=${rows.length} policies_covered=${covered ? 1 : 0} wrong=${wrongRows} prompt_rules_wrong=${wrongPrompts}`);
    cell(names.r10, unit !== undefined && covered && wrongRows === 0 && wrongPrompts === 0);
  }

  if (process.getuid?.() === 0) notReached(names.r11, "as root no folder is closed to the account");
  else {
    const flags = mkdtempSync(join(tmpdir(), "update-linux-unit-"));
    try {
      const present = join(flags, "present"), absent = join(flags, "absent"), closed = join(flags, "closed"), missing = join(flags, "missing");
      for (const dir of [present, absent, closed]) mkdirSync(dir);
      writeFileSync(join(present, "automatic-off"), "");
      writeFileSync(join(closed, "automatic-off"), "");
      chmodSync(closed, 0o000);
      const read = (dir: string) => unit?.installPolicy(dir);
      const pick = (dir: string) => unit ? unit.installMode(unit.installPolicy(dir)) : "absent-module";
      const ok = [
        read(present) === "off" && pick(present) === "admin-install",
        read(absent) === "on" && pick(absent) === "install",
        read(closed) === "unknown" && pick(closed) === undefined,
        read(missing) === "unknown" && pick(missing) === undefined,
      ];
      console.log(`  COUNT flag_reading present_off_admin=${ok[0] ? 1 : 0} absent_on_plain=${ok[1] ? 1 : 0} unsearchable_unknown_none=${ok[2] ? 1 : 0} missing_unknown_none=${ok[3] ? 1 : 0}`);
      cell(names.r11, unit !== undefined && ok.every(Boolean));
    } finally {
      try { chmodSync(join(flags, "closed"), 0o700); } catch { /* never created */ }
      rmSync(flags, { recursive: true, force: true });
    }
  }
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
}

if (passed + failed + unreached !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`update-linux-package-result.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
