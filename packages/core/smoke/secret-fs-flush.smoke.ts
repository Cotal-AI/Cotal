/**
 * The private store's atomic write flushes what it publishes.
 *
 * `writeSecretFileAtomic` writes a temp file and renames it over the record. A process crash leaves
 * the old record whole, but a power cut can bring back an empty or missing record unless the file's
 * bytes are flushed before the rename and the folder is flushed after it.
 *
 * The suite watches the real `fsyncSync`, `fdatasyncSync` and `renameSync` that a real write calls, by
 * wrapping node's own `fs` functions before the helper is loaded. The wrappers call the real
 * function and the helper itself is not replaced.
 *
 * Cells:
 *  C0  control: the write still replaces the record whole, privately, through one rename, and the
 *      watcher is live (it sees the helper's rename and a flush made through the same export);
 *  R1  replacing a record flushes that record's file before the rename;
 *  R2  replacing a record flushes its folder after the rename (not reached on Windows);
 *  R3  creating a first record flushes the file before the rename and the folder after it
 *      (the folder half is not reached on Windows);
 *  R4  a folder flush that fails after the rename (EIO) leaves the new record and returns normally
 *      (not reached on Windows);
 *  R5  a file flush that fails with EIO stops the write before the rename: the old record stays whole
 *      and no temp file is left;
 *  R6  a file flush that fails with EINVAL, a filesystem that cannot flush, lets the write go on.
 *  R4 to R6 make the watched flush throw. A fault the helper never reached, because it flushes nothing,
 *  counts as a failure.
 *
 * Output is fixed labels and counts. A cell whose setup did not hold prints NOT REACHED and is
 * counted apart from failed.
 *
 * Run: tsx packages/core/smoke/secret-fs-flush.smoke.ts
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Seen =
  | { readonly op: "flush"; readonly kind: "file" | "dir" | "other"; readonly dev: number; readonly ino: number }
  | { readonly op: "rename"; readonly to: string };

const isWin = process.platform === "win32";
const seen: Seen[] = [];
let watching = false;

type Call = (...args: unknown[]) => unknown;
const patch = fs as unknown as Record<string, Call>;
const real = { fsyncSync: patch.fsyncSync!, fdatasyncSync: patch.fdatasyncSync!, renameSync: patch.renameSync! };

let failing: { readonly kind: "file" | "dir"; readonly code: string } | undefined;
let injected = 0;

function flushWatcher(name: "fsyncSync" | "fdatasyncSync"): Call {
  return (...args) => {
    if (watching) {
      let kind: "file" | "dir" | "other" = "other";
      try {
        const info = fs.fstatSync(args[0] as number);
        kind = info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
        seen.push({ op: "flush", kind, dev: info.dev, ino: info.ino });
      } catch {
        seen.push({ op: "flush", kind: "other", dev: -1, ino: -1 });
      }
      if (failing?.kind === kind) {
        injected++;
        throw Object.assign(new Error(`${failing.code}: flush refused`), { code: failing.code });
      }
    }
    return real[name](...args);
  };
}
patch.fsyncSync = flushWatcher("fsyncSync");
patch.fdatasyncSync = flushWatcher("fdatasyncSync");
patch.renameSync = (...args) => {
  if (watching) seen.push({ op: "rename", to: String(args[1]) });
  return real.renameSync(...args);
};
syncBuiltinESMExports();

const { mkSecretDir, writeSecretFileAtomic } = await import("../src/secret-fs.js");

const root = fs.mkdtempSync(join(tmpdir(), "cotal-secret-flush-"));
const readSafe = (path: string): string => { try { return fs.readFileSync(path, "utf8"); } catch { return "\u0000ABSENT"; } };

interface Observation {
  readonly reached: boolean;
  readonly renamedAt: number;
  readonly fileFlushedBefore: boolean;
  readonly folderFlushedAfter: boolean;
  readonly replaced: boolean;
  readonly private: boolean;
  readonly leftovers: number;
  readonly renames: number;
  readonly threw: boolean;
  readonly injected: number;
  readonly record: string;
}

function observe(name: string, previous: string | undefined, fail?: { readonly kind: "file" | "dir"; readonly code: string }): Observation {
  const folder = join(root, name);
  mkSecretDir(folder);
  const target = join(folder, "record.json");
  if (previous !== undefined) fs.writeFileSync(target, previous, { mode: 0o600 });
  seen.length = 0;
  let threw = false;
  failing = fail;
  injected = 0;
  watching = true;
  try { writeSecretFileAtomic(target, "new\n"); } catch { threw = true; } finally { watching = false; failing = undefined; }
  const calls = seen.slice();
  const renamedAt = calls.findIndex((c) => c.op === "rename" && c.to === target);
  let fileIno = -1;
  let mode = 0;
  try { const info = fs.statSync(target); fileIno = info.ino; mode = info.mode & 0o777; } catch { /* absent */ }
  const folderInfo = fs.statSync(folder);
  const replaced = readSafe(target) === "new\n";
  return {
    reached: !threw && renamedAt >= 0 && replaced,
    threw,
    injected,
    record: readSafe(target),
    renamedAt,
    fileFlushedBefore: calls.some((c, i) => c.op === "flush" && c.kind === "file" && c.ino === fileIno && i < renamedAt),
    folderFlushedAfter: calls.some((c, i) => c.op === "flush" && c.kind === "dir" && c.ino === folderInfo.ino && c.dev === folderInfo.dev && i > renamedAt),
    replaced,
    private: isWin || mode === 0o600,
    leftovers: fs.readdirSync(folder).filter((n) => n !== "record.json").length,
    renames: calls.filter((c) => c.op === "rename").length,
  };
}

async function watcherIsLive(): Promise<boolean> {
  const probe = join(root, "probe.txt");
  fs.writeFileSync(probe, "probe\n");
  const ns = await import("node:fs");
  const fd = ns.openSync(probe, "r+");
  seen.length = 0;
  watching = true;
  try { ns.fsyncSync(fd); } finally { watching = false; ns.closeSync(fd); }
  return seen.some((c) => c.op === "flush" && c.kind === "file");
}

type Verdict = "pass" | "fail" | "not reached";
const tally = { pass: 0, fail: 0, "not reached": 0 };
function report(label: string, verdict: Verdict): void {
  tally[verdict]++;
  console.log(`${verdict === "pass" ? "PASS" : verdict === "fail" ? "FAIL" : "NOT REACHED"} ${label}`);
}

let live = false;
let replace: Observation | undefined;
let create: Observation | undefined;
let folderFails: Observation | undefined;
let fileFails: Observation | undefined;
let fileUnsupported: Observation | undefined;
try {
  live = await watcherIsLive();
  replace = observe("replace", "old\n");
  create = observe("create", undefined);
  folderFails = observe("folder-fails", "old\n", { kind: "dir", code: "EIO" });
  fileFails = observe("file-fails", "old\n", { kind: "file", code: "EIO" });
  fileUnsupported = observe("file-unsupported", "old\n", { kind: "file", code: "EINVAL" });
} catch {
  /* a cell whose setup did not hold reports NOT REACHED below */
}

report("C0 control: the write replaces the record whole and private through one rename, and the watcher is live",
  live && replace !== undefined && replace.reached && replace.private && replace.leftovers === 0 && replace.renames === 1 ? "pass" : "fail");

const ready = live && replace?.reached === true;
report("R1 replacing a record flushes its file before the rename", !ready ? "not reached" : replace!.fileFlushedBefore ? "pass" : "fail");
report("R2 replacing a record flushes its folder after the rename", !ready || isWin ? "not reached" : replace!.folderFlushedAfter ? "pass" : "fail");
report("R3 creating a first record flushes its file before the rename and its folder after it",
  !(live && create?.reached === true) || isWin ? "not reached" : create!.fileFlushedBefore && create!.folderFlushedAfter ? "pass" : "fail");

report("R4 a folder flush that fails after the rename leaves the write complete and returns normally",
  !live || folderFails === undefined || isWin ? "not reached"
    : folderFails.injected > 0 && !folderFails.threw && folderFails.record === "new\n" && folderFails.leftovers === 0 ? "pass" : "fail");
report("R5 a file flush that fails with an I/O error stops the write before the rename and keeps the old record",
  !live || fileFails === undefined ? "not reached"
    : fileFails.injected > 0 && fileFails.threw && fileFails.renamedAt < 0 && fileFails.record === "old\n" && fileFails.leftovers === 0 ? "pass" : "fail");
report("R6 a file flush that reports the filesystem cannot flush lets the write go on",
  !live || fileUnsupported === undefined ? "not reached"
    : fileUnsupported.injected > 0 && !fileUnsupported.threw && fileUnsupported.record === "new\n" && fileUnsupported.leftovers === 0 ? "pass" : "fail");

patch.fsyncSync = real.fsyncSync;
patch.fdatasyncSync = real.fdatasyncSync;
patch.renameSync = real.renameSync;
syncBuiltinESMExports();
fs.rmSync(root, { recursive: true, force: true });

console.log(`RESULT pass=${tally.pass} fail=${tally.fail} not_reached=${tally["not reached"]}`);
process.exit(tally.fail > 0 || tally["not reached"] > 0 ? 1 : 0);
