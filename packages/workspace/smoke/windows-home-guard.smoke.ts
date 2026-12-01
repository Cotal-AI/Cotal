/** Windows home and record-store decisions on made-up access lists, so they run on every platform.
 *  The reader stands in for the shipped binding. A real access list is the Windows-only proof.
 *
 *  Run: pnpm smoke:windows-home-guard
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandFailure } from "../src/output.js";
import { assertCotalHomeWriteProtection, assertProtectedEntry, readLocalRecordSource, withWindowsWriterRead, type WindowsWriterRead } from "../src/protected-records.js";
import type { WindowsSecurity } from "../src/windows-writer-gap.js";
import { writerGapThrough } from "../src/windows-writer-check.js";

const SELF = "S-1-5-21-1-2-3-1001";
const USERS = "S-1-5-32-545";
const FULL = 0x001f01ff;
const MODIFY = 0x001301bf;
const CI_OI = 0x3;

let checks = 0;
const check = (ok: unknown, what: string) => { assert.ok(ok, what); checks++; };
const allow = (sid: string, mask: number, flags = 0) => ({ sid, type: 0, mask, flags });
const dir = (dacl: ReturnType<typeof allow>[] | null, reparse = false): WindowsSecurity => ({ owner: SELF, dacl, directory: true, reparse });
const chain = (...parts: WindowsSecurity[]) => parts.map((security, index) => ({ path: index ? `ancestor-${index - 1}` : "entry", security }));

const ordinary = chain(dir([allow(SELF, FULL, CI_OI)]), dir([allow(SELF, FULL)]));
const writable = chain(dir([allow(SELF, FULL), allow(USERS, MODIFY, CI_OI)]), dir([allow(SELF, FULL)]));
const linked = chain(dir([allow(SELF, FULL)], true), dir([allow(SELF, FULL)]));

check(writerGapThrough("C:\\Users\\cotal\\AppData\\Local\\Cotal", (path) => {
  const found = ordinary.find((item) => item.path === "entry");
  if (path.endsWith("Cotal")) return found!.security;
  return ordinary[1]!.security;
}, () => SELF) === undefined, "an ordinary private home is accepted");
check(writerGapThrough("home", () => { throw new Error("unreadable"); }, () => SELF)?.reason === "could not be read", "a folder whose writer check cannot be read is a gap");
check(writerGapThrough(join(tmpdir(), "cotal-home-gap"), (path) => path.endsWith("cotal-home-gap") ? writable[0]!.security : writable[1]!.security, () => SELF)?.reason.startsWith("lets another account write") === true, "a home another account can write is a gap");
check(writerGapThrough(join(tmpdir(), "cotal-home-link"), (path) => path.endsWith("cotal-home-link") ? linked[0]!.security : linked[1]!.security, () => SELF)?.reason === "is a link, junction or other reparse point", "a junction or symbolic link is a gap");

const root = mkdtempSync(join(tmpdir(), "cotal-home-guard-"));
try {
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const saved = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  const read = ((path: string): ReturnType<WindowsWriterRead> => {
    if (path === home || path.endsWith("record.json")) throw new Error("unreadable");
    return dir([allow(SELF, FULL)]);
  }) as WindowsWriterRead;
  try {
    withWindowsWriterRead(read, () => {
      let refused = false;
      try { assertCotalHomeWriteProtection(); }
      catch (error) { refused = error instanceof CommandFailure && error.code === "PERMISSION_DENIED"; }
      check(refused, "a Windows home whose writer check cannot be read is refused");
      const link = join(root, "link");
      symlinkSync(home, link);
      let linkedEntry = false;
      try { assertProtectedEntry("the Cotal home", link, { isSymbolicLink: () => true } as never); }
      catch (error) { linkedEntry = error instanceof CommandFailure && error.code === "PERMISSION_DENIED"; }
      check(linkedEntry, "a Windows junction or symbolic link is refused where POSIX refuses a link");
      writeFileSync(join(home, "record.json"), "{}\n");
      let record = false;
      try { readLocalRecordSource(join(home, "record.json"), undefined, true); }
      catch (error) { record = error instanceof CommandFailure && error.code === "PERMISSION_DENIED"; }
      check(record, "a Windows record whose writer check cannot be read is refused");
    });
  } finally {
    Object.defineProperty(process, "platform", { value: original });
    if (saved === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = saved;
  }
} finally { rmSync(root, { recursive: true, force: true }); }

console.log(`windows-home-guard: ${checks} checks passed`);
