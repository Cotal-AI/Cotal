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
 *      refused opted-out, held or unresolved 2, a failure that changed nothing 5 (a run that recorded its own end before stage
 *      install, lock-wait or stopped, included, and a check that did says it couldn't check), anything unproven 3, an
 *      administrator's refusal PERMISSION_DENIED 2; every row's error code is compared exactly, an absent one included;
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
 *      unconfirmed (exit 3), never installed. resultOf gets the pointer as readPointer read it, { lastInstalled: { reading: "names",
 *      run } }, and the same file with a pointer naming it stays installed as a control;
 *  R13 the last-installed pointer read four ways, the window's split (linux_update_record.rs), through `update-linux-pointer.ts`
 *      readPointer(path, io?): real files for a valid pointer (names its run), no file (absent), a symbolic link to a valid
 *      pointer, a valid pointer padded past 4096 bytes, bytes that are not one pointer, and a listening socket, which cannot be
 *      opened (each broken), and an open or a read that fails on a regular file, given through the read's file operations, never a
 *      file mode (unreadable, also as root). Through the same operations: a valid pointer given in two parts names its run, and a
 *      read that never ends is broken, both when one read fills the buffer and when every read gives at most 100 bytes, which a
 *      reader must add up in more than one read, stopping at the first part that takes the total past 4096. Controls in the cell:
 *      the same failure given at open with ENOENT is absent, with ELOOP broken, and on a path that is not a regular file broken;
 *      two parts whose second makes it other bytes are broken;
 *  R14 the result of an installed run whose pointer is broken or unreadable, and of a run refused unresolved: each stays as it
 *      was (unknown exit 3, or refused exit 2) and names how an administrator installs, by the setting: `cotal update --self` with
 *      automatic installs off, the administrator unit with systemctl otherwise. A broken pointer with automatic installs on says
 *      the window's paused sentence; otherwise, and an unreadable pointer always, the unconfirmed sentence. Controls in the
 *      cell: a pointer naming the run is installed with no remedy, an absent one is unconfirmed with no remedy, and a check that
 *      found a newer version is unchanged by a broken pointer;
 *  R15 a run file read through the same bounded read as the pointer (`update-linux-pointer.ts` readText): a valid ended run given
 *      whole, one byte per read, in two parts split inside the JSON and padded to 4096 bytes in parts of 100 reads whole, and
 *      parseRunFile reads it valid; padded to 5000 bytes, or with every read failing, it gives no text. Every row counts its reads;
 *  R16 a check joins an activating check unit whose invocation names a run recorded as an install: the result is unknown, exit 3, and
 *      says the update may have changed Cotal. Control: with no record for that invocation it says it couldn't check;
 * A cell whose cases are not in the file in the expected number is NOT REACHED, counts as neither passed nor failed, and makes the
 * suite exit 1. Every printed line is a fixed label or a count: no case content, no path.
 *
 * Run: tsx bin/smoke/update-linux-package-result.smoke.ts
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { exitCode, type ErrorCode, type Outcome } from "@cotal-ai/workspace";
import { emitSentinel } from "@cotal-ai/smoke-kit";

const repo = resolve(import.meta.dirname, "../..");
const EXPECTED_CELLS = 14;
const EXPECTED_KINDS: Readonly<Record<string, number>> = { parse: 90, reconcile: 9, attribution: 15, "run-result": 31 };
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
type PointerRead = { readonly reading: "names"; readonly run: string } | { readonly reading: "absent" | "broken" | "unreadable" };
type Pointers = { readonly lastInstalled: PointerRead; readonly lastInstall?: PointerRead; readonly policy?: "on" | "off" | "unknown" };
const namesRun = (run: string): PointerRead => ({ reading: "names", run });
const readAs = (reading: "absent" | "broken" | "unreadable"): PointerRead => ({ reading });
interface PointerIo { open(path: string): number; isOther(path: string): boolean; isFile(fd: number): boolean; read(fd: number, buffer: Buffer): number; close(fd: number): void }
interface PointerModule { readText?(path: string, io?: PointerIo): string | undefined; readPointer(path: string, io?: PointerIo): { readonly reading: string; readonly run?: string } }
interface ReadingModule {
  reconcileRun(file: unknown, unit: unknown): Reading;
  attributeStart(input: unknown): Reading;
  resultOf(reading: Reading, file?: unknown, pointers?: Pointers, mode?: string): { readonly outcome: Outcome; readonly code?: ErrorCode; readonly message: string; readonly remedy?: string };
  readonly LINUX_UPDATE_SENTENCES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_FAILURE_SENTENCES: Readonly<Record<string, string | null>>;
  readonly LINUX_UPDATE_REFUSAL_SENTENCES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_REFUSAL_REMEDIES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_PAUSED?: string;
}
type Unit = { readonly activeState?: string; readonly invocationId?: string; readonly readFailed?: boolean };
interface PackageModule {
  attributed(mode: string, before: { names: string[]; unit: Unit }, startExit: number, io: {
    runs(): { files: unknown[] };
    unit(mode: string): Unit;
    pointers(): Pointers;
    wait(): void;
  }): { reading: Reading; file?: unknown; runMode: string; pointers?: Pointers };
}
interface RunResultCase {
  readonly input: {
    readonly mode: string;
    readonly format?: string;
    readonly before: { names: string[]; unit: Unit };
    readonly files: unknown[];
    readonly afterUnitFiles?: unknown[];
    readonly units: Record<string, Unit>;
    readonly lastInstall?: string;
    readonly lastInstalled?: string;
  };
  readonly expect: { cli: { exit: number; sentence: string } };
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
  r13: "the last-installed pointer reads as naming its run, absent, broken (link, oversize, bad bytes, socket) or unreadable (a failed read)",
  r14: "a broken or unreadable pointer, and a refusal while paused, name how an administrator installs, in the window's words",
  r15: "a run file read through the pointer's bounded read, in parts or whole, gives its whole text, and none past 4096 bytes or on a failed read",
  runResult: "interrupted updater runs give the shared exit and sentence",
  r16: "a joined check whose invocation is recorded as an install stays unconfirmed, and without a record says it could not check",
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
function resultRows(fixture: Fixture): readonly { readonly label: string; readonly reading: Reading; readonly file?: Record<string, unknown>; readonly pointers?: Pointers; readonly outcome: Outcome; readonly code?: ErrorCode; readonly exit: number }[] {
  const run = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const own = (caseName: string) => ({ reading: { reading: "latest-run-of-mode", run }, file: fileOf(fixture, caseName) });
  return [
    // Only a pointer proves an install: the installed row carries the last-installed pointer that names its run (R12).
    { label: "installed", ...own("parse: installed"), pointers: { lastInstalled: namesRun(run) }, outcome: "ok", exit: 0 },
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
    // A run that recorded its own end before stage install reads as its record: failed, exit 5. A check that did says only that it
    // couldn't check. A run that never recorded its end stays unknown.
    { label: "failed_lock_wait", ...own("parse: failed lock-wait at the lock"), outcome: "failed", code: "OPERATION_FAILED", exit: 5 },
    { label: "failed_stopped", ...own("parse: failed stopped at download"), outcome: "failed", code: "OPERATION_FAILED", exit: 5 },
    { label: "failed_stopped_check", ...own("parse: failed lock-wait on a check"), outcome: "failed", code: "OPERATION_FAILED", exit: 5 },
    { label: "unended_waiting", reading: { reading: "unproven" }, outcome: "unknown", code: "OPERATION_UNKNOWN", exit: 3 },
  ];
}

/** The pairs R5 compares: the entry's sentence and the shared cases' sentence, for each reading word the entry uses. */
function sentencePairs(fixture: Fixture, reading: ReadingModule): readonly [string | null | undefined, string | null | undefined][] {
  const words = ["ready", "current", "available", "unconfirmed"];
  const failures = ["signature", "network", "metadata", "install", "busy", "unsupported", "lock-wait", "stopped"];
  const refusals = ["opted-out", "held", "unresolved", "administrator-refused"];
  const remedies = ["administrator-refused"];
  return [
    ...words.map(word => [reading.LINUX_UPDATE_SENTENCES?.[word], fixture.sentences[word]] as [string | undefined, string | undefined]),
    ...failures.map(word => [reading.LINUX_UPDATE_FAILURE_SENTENCES?.[word], fixture.failureSentences[word]] as [string | null | undefined, string | null | undefined]),
    ...refusals.map(word => [reading.LINUX_UPDATE_REFUSAL_SENTENCES?.[word], fixture.refusalSentences?.[word]] as [string | undefined, string | undefined]),
    ...remedies.map(word => [reading.LINUX_UPDATE_REFUSAL_REMEDIES?.[word], fixture.refusalRemedies?.[word]] as [string | undefined, string | undefined]),
  ];
}

function gradeRunResults(cases: readonly Case[], fixture: Fixture, updater: PackageModule, reading: ReadingModule): boolean {
  const pointer = (value?: string): PointerRead => value === undefined ? readAs("absent") : value === "broken" ? readAs("broken") : namesRun(value);
  let graded = 0;
  let wrong = 0;
  for (const test of cases) {
    const { input, expect } = test as unknown as RunResultCase;
    const holderFinishes = input.format === "deb" && expect.cli.exit === 5;
    const held = holderFinishes ? (cases.find(row => row.name.startsWith("probe 4 (deb)")) as unknown as RunResultCase).input : undefined;
    let files = held?.files ?? input.files;
    let reads = 0;
    let readsAtUnit = 0;
    let waits = 0;
    const queried: string[] = [];
    const io = {
      runs: () => { reads++; return { files }; },
      unit: (mode: string) => {
        queried.push(mode);
        if (mode === input.mode) {
          readsAtUnit = reads;
          files = input.afterUnitFiles ?? files;
        }
        return (waits === 0 ? held?.units[mode] : undefined) ?? input.units[mode] ?? { activeState: "inactive", invocationId: "" };
      },
      pointers: () => ({ lastInstall: pointer(input.lastInstall), lastInstalled: pointer(input.lastInstalled), policy: "on" as const }),
      wait: () => { waits++; if (holderFinishes) files = input.files; },
    };
    graded++;
    try {
      const got = updater.attributed(input.mode, input.before, 1, io);
      const result = reading.resultOf(got.reading, got.file, got.pointers ?? io.pointers(), got.runMode);
      const wanted = fixture.failureSentences[expect.cli.sentence] ?? fixture.sentences[expect.cli.sentence];
      const waiting = input.files.some(file => (file as { state: string; mode: string }).state === "waiting" && (file as { mode: string }).mode === input.mode);
      const code = expect.cli.exit === 5 ? "OPERATION_FAILED" : "OPERATION_UNKNOWN";
      if (result.code !== code || exitCode(result.outcome, result.code) !== expect.cli.exit || result.message !== wanted
        || (!waiting && queried.some(mode => mode !== input.mode))
        || (input.afterUnitFiles !== undefined && (readsAtUnit === 0 || reads <= readsAtUnit))
        || (expect.cli.exit === 5 && waits !== Number(holderFinishes))) wrong++;
    } catch { wrong++; }
  }
  console.log(`  COUNT shared run results graded=${graded} expected=${EXPECTED_KINDS["run-result"]} wrong=${wrong}`);
  return graded === EXPECTED_KINDS["run-result"] && wrong === 0;
}

/** R16: the sentence a check gives after joining the invocation `run`, with the run files it can read. Every case is unknown, exit 3. */
function joinedCheckSentence(files: unknown[], run: string, updater: PackageModule, reading: ReadingModule): string | undefined {
  const pointers = (): Pointers => ({ lastInstall: readAs("absent"), lastInstalled: readAs("absent"), policy: "on" });
  const unit: Unit = { activeState: "activating", invocationId: run };
  const got = updater.attributed("check", { names: files.length ? [`${run}.json`] : [], unit }, 0, { runs: () => ({ files }), unit: () => unit, pointers, wait: () => {} });
  const result = reading.resultOf(got.reading, got.file, got.pointers ?? pointers(), got.runMode);
  return result.code === "OPERATION_UNKNOWN" && exitCode(result.outcome, result.code) === 3 ? result.message : undefined;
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

    const updater = await load<PackageModule>("update-linux-package.js");
    if (!updater || !reading) notReached(names.runResult, "the package updater or its reader did not load");
    else cell(names.runResult, gradeRunResults(ofKind("run-result"), fixture, updater, reading));

    if (!updater || !reading) notReached(names.r16, "the package updater or its reader did not load");
    else {
      const ended = fileOf(fixture, "parse: installed"), run = String(ended.run);
      const install = { ...ended, state: "running", stage: "check", outcome: null, changed: "no", candidate: null, installedAfter: null, ended: null };
      const recorded = joinedCheckSentence([install], run, updater, reading) === fixture.sentences.unconfirmed;
      const absent = joinedCheckSentence([], run, updater, reading) === fixture.failureSentences["check-incomplete"];
      console.log(`  COUNT joined_check recorded_install_unconfirmed=${recorded ? 1 : 0} no_record_check_incomplete=${absent ? 1 : 0}`);
      cell(names.r16, recorded && absent);
    }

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
      try { return reading?.resultOf({ reading: "latest-run-of-mode", run }, installed, { lastInstalled: lastInstalled === undefined ? readAs("absent") : namesRun(lastInstalled) }); } catch { return undefined; }
    };
    const proven = read(run), lagging = read(other), absent = read(undefined);
    const unconfirmed = (got: ReturnType<typeof read>) => got?.outcome === "unknown" && got.code === "OPERATION_UNKNOWN" && exitCode(got.outcome, got.code) === 3
      && got.message === fixture.sentences.unconfirmed;
    console.log(`  COUNT pointer_proof proven_ok=${proven?.outcome === "ok" ? 1 : 0} lagging_unconfirmed=${unconfirmed(lagging) ? 1 : 0} absent_unconfirmed=${unconfirmed(absent) ? 1 : 0}`);
    cell(names.r12, proven?.outcome === "ok" && unconfirmed(lagging) && unconfirmed(absent));
  }

  {
    // R13: real files, except the failed read, which is given through the read's file operations.
    const pointerModule = await load<PointerModule>("update-linux-pointer.js");
    const dir = mkdtempSync(join(tmpdir(), "update-linux-pointer-"));
    try {
      const run = "a".repeat(32);
      const valid = `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${run}"}\n`;
      writeFileSync(join(dir, "valid.json"), valid);
      symlinkSync(join(dir, "valid.json"), join(dir, "link.json"));
      writeFileSync(join(dir, "oversize.json"), valid + " ".repeat(4097));
      writeFileSync(join(dir, "bytes.json"), '{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"not a run id"}\n');
      // A socket at the path: open fails with ENXIO, so only what the path itself is tells it apart from a file that cannot be read.
      const socket = createServer();
      await new Promise<void>((done, fail) => { socket.once("error", fail); socket.listen(join(dir, "socket.json"), done); });
      const failing = (failAt: "open" | "read", code: string, other = false): PointerIo => ({
        open: path => { if (failAt === "open") throw Object.assign(new Error(code), { code }); return Number(path.length > 0); },
        isOther: () => other,
        isFile: () => true,
        read: () => { throw Object.assign(new Error(code), { code }); },
        close: () => undefined,
      });
      // A file given through the read's operations in parts, as a read that returns fewer bytes than asked for would give it. A part
      // larger than the buffer offered is given over as many reads as it takes, so no part is lost whatever the reader asks for.
      const inParts = (chunks: readonly Buffer[]): PointerIo => {
        const left = chunks.map(chunk => Buffer.from(chunk));
        return {
          open: () => 3, isOther: () => false, isFile: () => true, close: () => undefined,
          read: (_fd, buffer) => {
            while (left.length > 0 && left[0]!.length === 0) left.shift();
            const chunk = left[0];
            if (chunk === undefined || buffer.length === 0) return 0;
            const got = Math.min(chunk.length, buffer.length);
            chunk.copy(buffer, 0, 0, got);
            left[0] = chunk.subarray(got);
            return got;
          },
        };
      };
      // A read that never ends: every call fills the buffer it is given.
      const endless: PointerIo = { open: () => 3, isOther: () => false, isFile: () => true, close: () => undefined, read: (_fd, buffer) => buffer.fill(0x20).length };
      // A read that never ends and gives at most 100 bytes a call. Whatever buffers the reader offers, it must add the parts up and stop
      // at the first part that takes the total past 4096: more than one read (one read fails this), more than 4096 bytes (a reader that
      // stops at 4096 fails this), and no more than 4096 bytes before the last part it took (a reader that reads on past the bound fails
      // this). A reader with no bound never returns.
      const trickle = { calls: 0, bytes: 0, last: 0 };
      const trickling: PointerIo = {
        open: () => 3, isOther: () => false, isFile: () => true, close: () => undefined,
        read: (_fd, buffer) => {
          trickle.calls++;
          const got = Math.min(100, buffer.length);
          buffer.fill(0x20, 0, got);
          trickle.bytes += got;
          trickle.last = got;
          return got;
        },
      };
      const half = Math.floor(valid.length / 2);
      const read = (name: string, io?: PointerIo) => {
        try { return pointerModule?.readPointer(join(dir, name), io); } catch { return undefined; }
      };
      const rows: readonly [string, ReturnType<typeof read>, string][] = [
        ["names", read("valid.json"), "names"],
        ["absent", read("missing.json"), "absent"],
        ["link", read("link.json"), "broken"],
        ["oversize", read("oversize.json"), "broken"],
        ["bytes", read("bytes.json"), "broken"],
        ["open_fails", read("valid.json", failing("open", "EACCES")), "unreadable"],
        ["read_fails", read("valid.json", failing("read", "EIO")), "unreadable"],
        ["socket", read("socket.json"), "broken"],
        ["two_parts", read("valid.json", inParts([Buffer.from(valid.slice(0, half)), Buffer.from(valid.slice(half))])), "names"],
        ["control_two_parts_invalid", read("valid.json", inParts([Buffer.from(valid.slice(0, half)), Buffer.from("x")])), "broken"],
        ["endless", read("valid.json", endless), "broken"],
        ["trickle", read("valid.json", trickling), "broken"],
        ["control_open_enoent", read("valid.json", failing("open", "ENOENT")), "absent"],
        ["control_open_eloop", read("valid.json", failing("open", "ELOOP")), "broken"],
        ["control_open_fails_not_a_file", read("valid.json", failing("open", "ENXIO", true)), "broken"],
      ];
      await new Promise<void>(done => socket.close(() => done()));
      const wrong = rows.filter(([, got, want]) => got?.reading !== want || (want === "names" && got.run !== run));
      console.log(`  COUNT pointer_reading rows=${rows.length} wrong=${wrong.length}${wrong.map(([label]) => ` ${label}`).join("")}`);
      console.log(`  COUNT pointer_trickle reads=${trickle.calls} bytes=${trickle.bytes} last=${trickle.last}`);
      if (!pointerModule) notReached(names.r13, "update-linux-pointer.ts does not load");
      else cell(names.r13, rows.length === 15 && wrong.length === 0 && trickle.calls > 1 && trickle.bytes > 4096 && trickle.bytes - trickle.last <= 4096);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    // R14: the result half, with the pointers update-linux-package.ts passes.
    const installed = fileOf(fixture, "parse: installed"), refused = fileOf(fixture, "parse: refused unresolved"), newer = fileOf(fixture, "parse: newer available");
    const run = String(installed.run);
    const of = (file: Record<string, unknown>, pointers: Pointers) => {
      try { return reading?.resultOf({ reading: "latest-run-of-mode", run: String(file.run) }, file, pointers); } catch { return undefined; }
    };
    const off = "an administrator can install the update with `cotal update --self`";
    const unit = "an administrator can install the update with `systemctl start cotal-package-update@admin-install.service`";
    const paused = "Automatic updates are paused because Cotal couldn\u2019t confirm whether the last update finished. An administrator can install the update to continue.";
    type Want = { readonly exit: number; readonly message: string; readonly remedy?: string };
    const rows: readonly [string, Record<string, unknown>, Pointers, Want][] = [
      ["broken_on", installed, { lastInstalled: readAs("broken"), policy: "on" }, { exit: 3, message: paused, remedy: unit }],
      ["broken_off", installed, { lastInstalled: readAs("broken"), policy: "off" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: off }],
      ["broken_unknown", installed, { lastInstalled: readAs("broken"), policy: "unknown" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: unit }],
      ["unreadable_on", installed, { lastInstalled: readAs("unreadable"), policy: "on" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: unit }],
      ["unreadable_off", installed, { lastInstalled: readAs("unreadable"), policy: "off" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: off }],
      ["refused_unresolved_on", refused, { lastInstalled: namesRun("b".repeat(32)), policy: "on" }, { exit: 2, message: fixture.refusalSentences.unresolved!, remedy: unit }],
      ["refused_unresolved_off", refused, { lastInstalled: namesRun("b".repeat(32)), policy: "off" }, { exit: 2, message: fixture.refusalSentences.unresolved!, remedy: off }],
      ["control_proven", installed, { lastInstalled: namesRun(run), policy: "on" }, { exit: 0, message: fixture.sentences.ready!.replace("{version}", String(installed.installedAfter)) }],
      ["control_absent", installed, { lastInstalled: readAs("absent"), policy: "on" }, { exit: 3, message: fixture.sentences.unconfirmed! }],
      ["control_check_broken", newer, { lastInstalled: readAs("broken"), policy: "on" }, { exit: 0, message: fixture.sentences.available!.replace("{version}", String(newer.candidate)) }],
    ];
    const wrong = rows.filter(([, file, pointers, want]) => {
      const got = of(file, pointers);
      return got === undefined || exitCode(got.outcome, got.code) !== want.exit || got.message !== want.message || got.remedy !== want.remedy;
    });
    console.log(`  COUNT pointer_results rows=${rows.length} wrong=${wrong.length}${wrong.map(([label]) => ` ${label}`).join("")}`);
    cell(names.r14, reading !== undefined && rows.length === 10 && wrong.length === 0 && reading.LINUX_UPDATE_PAUSED === paused);
  }

  {
    // R15: a run file through the shipped bounded read, with the reads given in parts.
    const pointerModule = await load<PointerModule>("update-linux-pointer.js");
    const b = "b".repeat(32);
    const file = JSON.stringify({
      kind: "cotal-linux-package-update-run", schema: 1, run: b, mode: "install", started: 1000, state: "ended", stage: "install",
      outcome: "failed", code: "install", changed: "maybe", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: null,
      resolvedBy: null, ended: 2000,
    });
    // Each open gives the bytes again, in parts of at most `size` bytes; `fails` makes every read throw.
    const delivered = (bytes: Buffer, size: number, fails = false) => {
      const count = { reads: 0 };
      let left = Buffer.alloc(0);
      const io: PointerIo = {
        open: () => { left = Buffer.from(bytes); return 3; }, isOther: () => false, isFile: () => true, close: () => undefined,
        read: (_fd, buffer) => {
          count.reads++;
          if (fails) throw Object.assign(new Error("EIO"), { code: "EIO" });
          const got = Math.min(size, left.length, buffer.length);
          left.copy(buffer, 0, 0, got);
          left = left.subarray(got);
          return got;
        },
      };
      return { io, count };
    };
    const whole = Buffer.from(file);
    const padded = (to: number) => Buffer.from(file + " ".repeat(to - whole.length));
    type Row = { readonly label: string; readonly bytes: Buffer; readonly size: number; readonly fails?: boolean; readonly reads: number; readonly text: boolean };
    const rows: readonly Row[] = [
      { label: "control_whole", bytes: whole, size: whole.length, reads: 2, text: true },
      { label: "one_byte", bytes: whole, size: 1, reads: 317, text: true },
      { label: "mid_json", bytes: whole, size: 158, reads: 3, text: true },
      { label: "control_padded_4096", bytes: padded(4096), size: 100, reads: 42, text: true },
      { label: "over_4096", bytes: padded(5000), size: 100, reads: 41, text: false },
      { label: "read_fails", bytes: whole, size: 1, fails: true, reads: 1, text: false },
    ];
    const wrong = rows.filter(row => {
      const { io, count } = delivered(row.bytes, row.size, row.fails);
      try {
        const text = pointerModule?.readText?.(`/run-files/${b}.json`, io);
        if (count.reads !== row.reads) return true;
        if (!row.text) return text !== undefined;
        return text !== row.bytes.toString("utf8") || runs?.parseRunFile(`${b}.json`, text).reading !== "valid";
      } catch { return true; }
    });
    const reads = rows.map(row => ` ${row.label}=${row.reads}`).join("");
    console.log(`  COUNT run_reading rows=${rows.length} wrong=${wrong.length}${wrong.map(row => ` ${row.label}`).join("")} reads${reads}`);
    if (!pointerModule?.readText) notReached(names.r15, "update-linux-pointer.ts has no readText");
    else cell(names.r15, runs !== undefined && rows.length === 6 && wrong.length === 0);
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
