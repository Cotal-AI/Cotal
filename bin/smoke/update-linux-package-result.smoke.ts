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
 *  R14 the result by pointer state, as one table: every value the pointer collector can return for last-install (naming the
 *      reported run or another, with that run ended, running or neither; absent; broken; unreadable) by every value for
 *      last-installed (naming the reported run or another; absent; broken; unreadable), 45 rows, each against 8 run outcomes
 *      (installed, up to date, newer available, refused unresolved, held or opted out, a failed code, changed maybe). Each of the
 *      360 cells writes out its exit, sentence, remedy and warning, and the cell checks that the rows are the whole product, each
 *      once, with every outcome. While installs are paused, three outcomes warn: installed, up to date and newer available.
 *      Six rows give the remedy and the paused sentence by setting (`cotal update --self` with automatic installs off, the
 *      administrator unit otherwise). The collector's own rows write every read to one ordered log and assert it whole, a pass
 *      being last-install, that run's file, then last-installed, and a grouped log with the same counts is the order check's
 *      control, which it must call wrong. Two agreeing passes end the read; a run that wrote last-install and ended between two
 *      passes, a run that ended between two passes, and a last-installed that moved each take a third pass; a last-install that
 *      never holds still gives up after four passes as unreadable; a run still running claims nothing;
 *  R15 a run file read through the same bounded read as the pointers (`update-linux-pointer.ts` readText), driven by the real
 *      collectPointers in the paused state: last-install names B, last-installed names A, and B's valid ended file is given whole,
 *      one byte per read, in two parts split inside the JSON, padded to 4096 bytes in parts of 100 (each reads ended, so a proven
 *      check keeps its result and gets the pause note), padded to 5000 bytes in parts of 100, and with every read failing (each
 *      reads none, with no note). Every row counts its reads;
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
const EXPECTED_CELLS = 12;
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
type PointerRead = { readonly reading: "names"; readonly run: string } | { readonly reading: "absent" | "broken" | "unreadable" };
type Pointers = {
  readonly lastInstalled: PointerRead; readonly lastInstall?: PointerRead; readonly lastInstallRun?: "ended" | "running" | "none";
  readonly policy?: "on" | "off" | "unknown";
};
const namesRun = (run: string): PointerRead => ({ reading: "names", run });
const readAs = (reading: "absent" | "broken" | "unreadable"): PointerRead => ({ reading });
interface PointerIo { open(path: string): number; isOther(path: string): boolean; isFile(fd: number): boolean; read(fd: number, buffer: Buffer): number; close(fd: number): void }
interface PointerModule { readText?(path: string, io?: PointerIo): string | undefined; readPointer(path: string, io?: PointerIo): { readonly reading: string; readonly run?: string } }
interface ReadingModule {
  reconcileRun(file: unknown, unit: unknown): Reading;
  attributeStart(input: unknown): Reading;
  resultOf(reading: Reading, file?: unknown, pointers?: Pointers): { readonly outcome: Outcome; readonly code?: ErrorCode; readonly message: string; readonly remedy?: string; readonly warning?: string };
  readonly LINUX_UPDATE_SENTENCES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_FAILURE_SENTENCES: Readonly<Record<string, string | null>>;
  readonly LINUX_UPDATE_REFUSAL_SENTENCES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_REFUSAL_REMEDIES: Readonly<Record<string, string>>;
  readonly LINUX_UPDATE_PAUSED?: string;
  readonly LINUX_UPDATE_PAUSED_NOTE?: string;
  readonly POINTER_ATTEMPTS?: number;
  collectPointers?(source: {
    pointer(name: "last-install.json" | "last-installed.json"): PointerRead;
    runText(run: string): string | undefined;
  }): Omit<Pointers, "policy">;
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
  r14: "every pointer value by every run outcome gives its written exit, sentence, remedy and warning, and the collector reads until two passes agree",
  r15: "a run file read through the pointers' bounded read, in parts or whole, reads ended, so a proven check keeps its result and the pause note",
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
    type Want = { readonly exit: number; readonly message: string; readonly remedy?: string; readonly warning?: string };
    // The note the three proven results (installed, up to date, newer available) carry while installs are paused, with the
    // remedy for the setting.
    const note = "Installs are paused because Cotal couldn\u2019t confirm whether an earlier update finished.";
    const noteOn = `${note} An administrator can install the update with \`systemctl start cotal-package-update@admin-install.service\`.`;
    const noteOff = `${note} An administrator can install the update with \`cotal update --self\`.`;
    const other = "c".repeat(32);
    const ready = fixture.sentences.ready!.replace("{version}", String(installed.installedAfter));
    const none = fileOf(fixture, "parse: up to date");
    // The whole table: every value the pointer collector can return for last-install (9) by every value for last-installed (5),
    // each against 8 run outcomes from the shared cases. "this" is the run the result reports; last-install's other run is a later
    // run, last-installed's other run is neither. Each cell is written out: exit, sentence, remedy, warning. Policy is "on", so a
    // remedy is the administrator unit.
    type InstallValue = "this_ended" | "this_running" | "this_none" | "other_ended" | "other_running" | "other_none" | "absent" | "broken" | "unreadable";
    type InstalledValue = "this" | "other" | "absent" | "broken" | "unreadable";
    type Ending = "installed" | "none" | "newer" | "refused_unresolved" | "refused_held" | "refused_opted_out" | "failed_network" | "changed_maybe";
    type Expected = readonly [number, string, "unit" | "none", "yes" | "no"];
    const installValues: readonly InstallValue[] = ["this_ended", "this_running", "this_none", "other_ended", "other_running", "other_none", "absent", "broken", "unreadable"];
    const installedValues: readonly InstalledValue[] = ["this", "other", "absent", "broken", "unreadable"];
    const endings: readonly Ending[] = ["installed", "none", "newer", "refused_unresolved", "refused_held", "refused_opted_out", "failed_network", "changed_maybe"];
    const files: Readonly<Record<Ending, Record<string, unknown>>> = {
      installed, none, newer, refused_unresolved: refused,
      refused_held: fileOf(fixture, "parse: refused held"), refused_opted_out: fileOf(fixture, "parse: refused opted-out"),
      failed_network: fileOf(fixture, "parse: failed network before install"), changed_maybe: fileOf(fixture, "parse: failed install at the install stage"),
    };
    const messages: Readonly<Record<string, string>> = {
      ready, paused, unconfirmed: fixture.sentences.unconfirmed!, current: fixture.sentences.current!,
      available: fixture.sentences.available!.replace("{version}", String(newer.candidate)),
      refused_unresolved: fixture.refusalSentences.unresolved!, refused_held: fixture.refusalSentences.held!,
      refused_opted_out: fixture.refusalSentences["opted-out"]!, failed_network: fixture.failureSentences.network!,
    };
    const later = "b".repeat(32);
    const lastInstallOf = (value: InstallValue): Pick<Pointers, "lastInstall" | "lastInstallRun"> => {
      if (value === "absent" || value === "broken" || value === "unreadable") return { lastInstall: readAs(value) };
      const [who, state] = value.split("_") as ["this" | "other", "ended" | "running" | "none"];
      return { lastInstall: namesRun(who === "this" ? run : later), lastInstallRun: state };
    };
    const lastInstalledOf = (value: InstalledValue): PointerRead =>
      value === "this" ? namesRun(run) : value === "other" ? namesRun(other) : readAs(value);
    // [last-install, last-installed, { ending: [exit, sentence, remedy, warning] }]
    const product: readonly (readonly [InstallValue, InstalledValue, Readonly<Record<Ending, Expected>>])[] = [
      ["this_ended", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_ended", "other", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_ended", "absent", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_ended", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_ended", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_running", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_running", "other", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_running", "absent", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_running", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_running", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_none", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_none", "other", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_none", "absent", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_none", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["this_none", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_ended", "this", { installed: [0, "ready", "none", "yes"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_ended", "other", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_ended", "absent", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_ended", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_ended", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_running", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_running", "other", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_running", "absent", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_running", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_running", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_none", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_none", "other", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_none", "absent", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_none", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["other_none", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["absent", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["absent", "other", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["absent", "absent", { installed: [3, "unconfirmed", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["absent", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["absent", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["broken", "this", { installed: [0, "ready", "none", "yes"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["broken", "other", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["broken", "absent", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["broken", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["broken", "unreadable", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["unreadable", "this", { installed: [0, "ready", "none", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["unreadable", "other", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["unreadable", "absent", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["unreadable", "broken", { installed: [3, "paused", "unit", "no"], none: [0, "current", "none", "yes"], newer: [0, "available", "none", "yes"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
      ["unreadable", "unreadable", { installed: [3, "unconfirmed", "unit", "no"], none: [0, "current", "none", "no"], newer: [0, "available", "none", "no"], refused_unresolved: [2, "refused_unresolved", "unit", "no"], refused_held: [2, "refused_held", "none", "no"], refused_opted_out: [2, "refused_opted_out", "none", "no"], failed_network: [5, "failed_network", "none", "no"], changed_maybe: [3, "unconfirmed", "none", "no"] }],
    ];
    const keys = product.map(([install, installedValue]) => `${install}/${installedValue}`);
    const full = installValues.flatMap(install => installedValues.map(installedValue => `${install}/${installedValue}`));
    const complete = keys.length === full.length && new Set(keys).size === keys.length && full.every(key => keys.includes(key))
      && product.every(([, , cells]) => endings.every(ending => cells[ending] !== undefined) && Object.keys(cells).length === endings.length);
    const cells = product.reduce((count, [, , row]) => count + Object.keys(row).length, 0);
    const productWrong = product.flatMap(([install, installedValue, row]) => endings.filter(ending => {
      const [exit, message, remedy, warning] = row[ending];
      const got = of(files[ending], { ...lastInstallOf(install), lastInstalled: lastInstalledOf(installedValue), policy: "on" });
      return got === undefined || exitCode(got.outcome, got.code) !== exit || got.message !== messages[message]
        || got.remedy !== (remedy === "unit" ? unit : undefined) || got.warning !== (warning === "yes" ? noteOn : undefined);
    }).map(ending => `${install}/${installedValue}/${ending}`));
    console.log(`  COUNT pointer_product rows=${product.length} cells=${cells} complete=${complete} wrong=${productWrong.length}${productWrong.map(key => ` ${key}`).join("")}`);

    // The remedy and the paused sentence by setting, which the product holds at "on".
    const rows: readonly [string, Record<string, unknown>, Pointers, Want][] = [
      ["broken_off", installed, { lastInstalled: readAs("broken"), policy: "off" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: off }],
      ["broken_unknown", installed, { lastInstalled: readAs("broken"), policy: "unknown" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: unit }],
      ["unreadable_off", installed, { lastInstalled: readAs("unreadable"), policy: "off" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: off }],
      ["refused_unresolved_off", refused, { lastInstalled: namesRun(later), policy: "off" }, { exit: 2, message: fixture.refusalSentences.unresolved!, remedy: off }],
      ["install_pending_off", installed, { lastInstalled: namesRun(other), lastInstall: namesRun(run), lastInstallRun: "ended", policy: "off" }, { exit: 3, message: fixture.sentences.unconfirmed!, remedy: off }],
      ["check_none_pending_off", none, { lastInstalled: namesRun(other), lastInstall: namesRun(run), lastInstallRun: "ended", policy: "off" }, { exit: 0, message: fixture.sentences.current!, warning: noteOff }],
    ];
    const wrong = rows.filter(([, file, pointers, want]) => {
      const got = of(file, pointers);
      return got === undefined || exitCode(got.outcome, got.code) !== want.exit || got.message !== want.message || got.remedy !== want.remedy
        || got.warning !== want.warning;
    });
    console.log(`  COUNT pointer_policy rows=${rows.length} wrong=${wrong.length}${wrong.map(([label]) => ` ${label}`).join("")}`);

    // The collector itself, driven through scripted reads. Each read of a pointer takes the next answer its script has for that file,
    // and each read of a run's file the next text its script has for that run; the last answer repeats. Every read is logged in order.
    const runFile = (id: string, state: "ended" | "running"): string => JSON.stringify({
      kind: "cotal-linux-package-update-run", schema: 1, run: id, mode: "install", started: 1000, state, stage: "install",
      outcome: state === "ended" ? "failed" : null, code: state === "ended" ? "install" : null, changed: "maybe", installedBefore: "0.206.0",
      candidate: "0.207.0", installedAfter: null, resolvedBy: null, ended: state === "ended" ? 2000 : null,
    });
    const a = "a".repeat(32), b = "b".repeat(32);
    type Script = { readonly install: readonly PointerRead[]; readonly installed: readonly PointerRead[]; readonly runs: Readonly<Record<string, readonly string[]>> };
    // The three readers write to one ordered log: I for last-install, R for the run file it names, D for last-installed.
    const collect = (script: Script) => {
      const calls = { install: 0, installed: 0 };
      const log: string[] = [];
      const runReads: Record<string, number> = {};
      const take = <T,>(list: readonly T[], n: number): T => list[Math.min(n, list.length - 1)]!;
      const got = reading?.collectPointers?.({
        pointer: name => {
          if (name === "last-install.json") { log.push("I"); return take(script.install, calls.install++); }
          log.push("D"); return take(script.installed, calls.installed++);
        },
        runText: id => { log.push("R"); const texts = script.runs[id]; if (!texts) return undefined; const n = runReads[id] ?? 0; runReads[id] = n + 1; return take(texts, n); },
      });
      return { got, log: log.join(" ") };
    };
    // A log is in order when it splits into passes that are each "I R D" or "I D": last-install, then its run, then last-installed.
    const ordered = (log: string): boolean => /^I (R )?D( I (R )?D)*$/.test(log);
    type Collected = { readonly label: string; readonly script: Script; readonly paused: boolean; readonly lastInstall: string; readonly lastInstallRun?: string;
      readonly lastInstalled: string; readonly log: string };
    const shown = (pointer: PointerRead | undefined): string => pointer === undefined ? "none" : pointer.reading === "names" ? pointer.run.slice(0, 1) : pointer.reading;
    const collected: readonly Collected[] = [
      // A run B writes last-install and ends between the first two passes: they differ, the second and third agree on B ended.
      { label: "restart_sees_later_run", script: { install: [namesRun(a), namesRun(b)], installed: [namesRun(a)], runs: { [a]: [runFile(a, "ended")], [b]: [runFile(b, "ended")] } },
        paused: true, lastInstall: "b", lastInstallRun: "ended", lastInstalled: "a", log: "I R D I R D I R D" },
      // last-install changes on every pass: three comparisons differ, four passes, and last-install is given as unreadable.
      { label: "never_holds_still", script: { install: [namesRun(a), namesRun(b), namesRun(a), namesRun(b)], installed: [namesRun(a)], runs: { [a]: [runFile(a, "ended")], [b]: [runFile(b, "ended")] } },
        paused: false, lastInstall: "unreadable", lastInstalled: "a", log: "I R D I R D I R D I R D" },
      // Control: A named by both, A ended, holding still: no pause, in two passes.
      { label: "control_stable_both_a", script: { install: [namesRun(a)], installed: [namesRun(a)], runs: { [a]: [runFile(a, "ended")] } },
        paused: false, lastInstall: "a", lastInstallRun: "ended", lastInstalled: "a", log: "I R D I R D" },
      // B still running: no claim.
      { label: "b_running", script: { install: [namesRun(b)], installed: [namesRun(a)], runs: { [b]: [runFile(b, "running")] } },
        paused: false, lastInstall: "b", lastInstallRun: "running", lastInstalled: "a", log: "I R D I R D" },
      // The worker's window between recording B ended and writing last-installed, holding still: paused, as pausedBy's comment says.
      { label: "window_b_ended_installed_old", script: { install: [namesRun(b)], installed: [namesRun(a)], runs: { [b]: [runFile(b, "ended")] } },
        paused: true, lastInstall: "b", lastInstallRun: "ended", lastInstalled: "a", log: "I R D I R D" },
      // The pointers hold still, and B reads running in the first pass and ended from the second: a third pass agrees on ended.
      { label: "b_ends_between", script: { install: [namesRun(b)], installed: [namesRun(a)], runs: { [b]: [runFile(b, "running"), runFile(b, "ended")] } },
        paused: true, lastInstall: "b", lastInstallRun: "ended", lastInstalled: "a", log: "I R D I R D I R D" },
      // last-installed moves from A to B between the first two passes: a third pass agrees, with B in both.
      { label: "installed_moves", script: { install: [namesRun(b)], installed: [namesRun(a), namesRun(b)], runs: { [b]: [runFile(b, "ended")] } },
        paused: false, lastInstall: "b", lastInstallRun: "ended", lastInstalled: "b", log: "I R D I R D I R D" },
      // Control: B running in every pass: two passes, running, no pause.
      { label: "control_b_running_every_pass", script: { install: [namesRun(b)], installed: [namesRun(a)], runs: { [b]: [runFile(b, "running"), runFile(b, "running")] } },
        paused: false, lastInstall: "b", lastInstallRun: "running", lastInstalled: "a", log: "I R D I R D" },
    ];
    const collectedWrong = collected.filter(row => {
      const { got, log } = collect(row.script);
      if (!got) return true;
      const pausedNow = reading?.resultOf({ reading: "latest-run-of-mode", run: String(none.run) }, none, { ...got, policy: "on" })?.warning !== undefined;
      return pausedNow !== row.paused || shown(got.lastInstall) !== row.lastInstall || got.lastInstallRun !== row.lastInstallRun
        || shown(got.lastInstalled) !== row.lastInstalled || log !== row.log || !ordered(log);
    });
    // The order check's control: the same counts as two passes, read grouped, which it must call wrong.
    const orderControlWrong = !ordered("I I R R D D");
    console.log(`  COUNT pointer_collect rows=${collected.length} wrong=${collectedWrong.length}${collectedWrong.map(row => ` ${row.label}`).join("")} attempts=${reading?.POINTER_ATTEMPTS ?? "none"} order_control=${orderControlWrong ? "wrong" : "accepted"}`);
    cell(names.r14, reading !== undefined && product.length === 45 && cells === 360 && complete && productWrong.length === 0
      && rows.length === 6 && wrong.length === 0 && reading.LINUX_UPDATE_PAUSED === paused && reading.LINUX_UPDATE_PAUSED_NOTE === note
      && collected.length === 8 && collectedWrong.length === 0 && orderControlWrong && reading.POINTER_ATTEMPTS === 3);
  }

  {
    // R15: B's run file through the shipped reader, driven by the real collectPointers, with the reads given in parts.
    const pointerModule = await load<PointerModule>("update-linux-pointer.js");
    const a = "a".repeat(32), b = "b".repeat(32);
    const file = JSON.stringify({
      kind: "cotal-linux-package-update-run", schema: 1, run: b, mode: "install", started: 1000, state: "ended", stage: "install",
      outcome: "failed", code: "install", changed: "maybe", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: null,
      resolvedBy: null, ended: 2000,
    });
    const none = fileOf(fixture, "parse: up to date");
    const note = "Installs are paused because Cotal couldn\u2019t confirm whether an earlier update finished. An administrator can install the update with `systemctl start cotal-package-update@admin-install.service`.";
    // Each open of B's file gives its bytes again, in parts of at most `size` bytes; `fails` makes every read throw.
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
    const padded = (to: number) => Buffer.from(file + " ".repeat(to - Buffer.byteLength(file)));
    const whole = Buffer.from(file);
    type Row = { readonly label: string; readonly bytes: Buffer; readonly size: number; readonly fails?: boolean; readonly reads: number; readonly state: string; readonly noted: boolean };
    const rows: readonly Row[] = [
      { label: "control_whole", bytes: whole, size: whole.length, reads: 4, state: "ended", noted: true },
      { label: "one_byte", bytes: whole, size: 1, reads: 634, state: "ended", noted: true },
      { label: "mid_json", bytes: whole, size: 158, reads: 6, state: "ended", noted: true },
      { label: "control_padded_4096", bytes: padded(4096), size: 100, reads: 84, state: "ended", noted: true },
      { label: "over_4096", bytes: padded(5000), size: 100, reads: 82, state: "none", noted: false },
      { label: "read_fails", bytes: whole, size: 1, fails: true, reads: 2, state: "none", noted: false },
    ];
    const wrong = rows.filter(row => {
      const { io, count } = delivered(row.bytes, row.size, row.fails);
      const calls = { install: 0, installed: 0, runs: 0 };
      try {
        const got = reading?.collectPointers?.({
          pointer: name => { if (name === "last-install.json") { calls.install++; return namesRun(b); } calls.installed++; return namesRun(a); },
          runText: id => { calls.runs++; return pointerModule?.readText?.(`/run-files/${id}.json`, io); },
        });
        if (!got) return true;
        const result = reading?.resultOf({ reading: "latest-run-of-mode", run: String(none.run) }, none, { ...got, policy: "on" });
        return got.lastInstallRun !== row.state || count.reads !== row.reads || calls.install !== 2 || calls.installed !== 2 || calls.runs !== 2
          || result?.outcome !== "no-op" || result.message !== fixture.sentences.current || (result.warning === note) !== row.noted
          || (row.noted ? false : result.warning !== undefined);
      } catch { return true; }
    });
    const reads = rows.map(row => ` ${row.label}=${row.reads}`).join("");
    console.log(`  COUNT run_reading rows=${rows.length} wrong=${wrong.length}${wrong.map(row => ` ${row.label}`).join("")} reads${reads}`);
    if (!pointerModule?.readText) notReached(names.r15, "update-linux-pointer.ts has no readText");
    else cell(names.r15, reading !== undefined && rows.length === 6 && wrong.length === 0);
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
