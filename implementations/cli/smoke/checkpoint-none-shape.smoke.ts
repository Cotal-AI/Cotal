/**
 * A seat checkpoint whose repository block is `{ kind: "none" }`: the shape for a seat whose folder is no repository, carried by leaving the folder where it is.
 *
 * It drives the real functions with no stack, no broker and no Manager: `parseSeatCheckpoint` and `seatCheckpointFiles` (packages/workspace/src/seat-checkpoint.ts) and
 * `restoreSeatCheckpoints` (implementations/cli/src/lib/seat-restore.ts). The record is sealed by the real writer. The type does not allow the shape yet, so the
 * block is cast where it is built; the cast goes when the type does.
 *
 * What it asserts, and where each line comes from:
 *  - the shape is `{ kind: "none" }` and no other object that lacks `base` (ruled: additive inside v1);
 *  - a restore leaves the folder as it is, makes no staging or superseded sibling, and reads no repository file (ruled: nothing restored);
 *  - a none seat whose folder is absent is refused before anything is placed (reviewer's rule 1: refuse before custody is claimed; restoreSeatCheckpoints runs before the claim);
 *  - a record whose profile block names no config digest is refused by the parse, and the refusal names the field;
 *  - its session files are placed by the anchor rules when the destination path is absent or holds identical bytes, and a different file there is refused and left as it is (reviewer's rule 2).
 * It asserts nothing about the refusal's words, which are not decided.
 *
 * Predicted at main fc88dbe176: the three controls PASS (a shape without base, an extra member, and a repository shape are judged as before); the parse cell and the file-list cell FAIL;
 * the restore cell FAILs; the four cells that need a none seat to restore at all read NOT REACHED, since they are graded only where that restore cell passed.
 *
 * Run: pnpm smoke:checkpoint-none-shape
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import { createSeatCheckpointWriter, parseSeatCheckpoint, seatCheckpointFiles, type SeatCheckpoint } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { restoreSeatCheckpoints } from "../src/lib/seat-restore.js";

const { check, finish } = createSuite();
const scratch = mkdtempSync(join(tmpdir(), "cotal-checkpoint-none-"));
const SPACE = "none_shape";
const POINTER_PATH = "sessions/pointer.json";
const POINTER_BYTES = `${JSON.stringify({ sessionId: "synthetic-session" })}\n`;
const FOLDER_BYTES = "a file in a folder that is no repository\n";
// The type does not allow this block yet. This is the one place that says so.
const NONE = { kind: "none" } as unknown as SeatCheckpoint["repository"];
let notReached = 0;
const unreached = (line: string, why: string): void => { notReached++; console.log(`NOT REACHED ${line} (${why})`); };

interface Built { readonly directory: string; readonly checkpoint: SeatCheckpoint; readonly root: string; readonly cwd: string }

/** A none-seat checkpoint sealed by the real writer, beside a folder and a workspace root of its own. `pointer` adds a session pointer that lands under the workspace root. */
function build(label: string, options: { folder: "present" | "absent"; pointer: boolean }): Built {
  const base = join(scratch, label);
  const root = join(base, "root"), cwd = join(base, "folder"), source = join(base, "pointer-source.json");
  mkdirSync(root, { recursive: true });
  if (options.folder === "present") {
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "notes.txt"), FOLDER_BYTES);
  }
  writeFileSync(source, POINTER_BYTES);
  const writer = createSeatCheckpointWriter(join(base, "checkpoint"));
  const pointer = options.pointer ? writer.captureFile("session-pointer.json", "session-pointer", source, { anchor: "workspace-root", path: POINTER_PATH }) : undefined;
  const checkpoint = writer.seal({
    entry: {},
    space: SPACE,
    name: "none-seat",
    lifecycleUid: mintLifecycleUid(),
    generation: 0,
    capturedAt: new Date().toISOString(),
    recencyHorizonMs: 24 * 60 * 60 * 1000,
    profile: { configSha256: "a".repeat(64) },
    repository: NONE,
    session: { continuity: "fresh", ...(pointer ? { pointer } : {}), store: [] },
  });
  return { directory: writer.directory, checkpoint, root, cwd };
}

type Outcome = "resolved" | "SeatRestoreError" | "other-error";
function restore(built: Built): Outcome {
  try {
    restoreSeatCheckpoints({ root: built.root, seats: [{ name: "none-seat", directory: built.directory, checkpoint: built.checkpoint, cwd: built.cwd }] });
    return "resolved";
  } catch (error) {
    return error instanceof Error && error.name === "SeatRestoreError" ? "SeatRestoreError" : "other-error";
  }
}

const parses = (value: unknown): boolean => {
  try { parseSeatCheckpoint(JSON.parse(JSON.stringify(value))); return true; } catch { return false; }
};
const refusal = (value: unknown): string => {
  try { parseSeatCheckpoint(JSON.parse(JSON.stringify(value))); return "parsed"; } catch (error) { return error instanceof Error ? `${error.name}: ${error.message}` : "not an error"; }
};
const file = (path: string) => ({ path, size: 1, sha256: "b".repeat(64), kind: "bundle" as const });

try {
  // Controls: what the parser already judges, so a change that makes it accept more shows here.
  const recordOf = (repository: unknown, profile: unknown = { configSha256: "a".repeat(64) }): unknown => ({
    format: "cotal-seat-checkpoint/v1", entry: {}, space: SPACE, name: "seat", lifecycleUid: mintLifecycleUid(), generation: 0,
    capturedAt: new Date().toISOString(), recencyHorizonMs: 1000, profile, repository,
    session: { continuity: "fresh", store: [] },
  });
  const full = { base: "c".repeat(40), untrackedSelection: "rule", status: "", bundle: file("repo.bundle"), indexDiff: file("repo.index.diff"), worktreeDiff: file("repo.worktree.diff"), untracked: file("repo.untracked.tar") };
  check("a repository block with its base and four files still parses", parses(recordOf(full)), { parses: parses(recordOf(full)) });
  check("a repository block with no base and no none kind is refused", !parses(recordOf({})), { parses: parses(recordOf({})) });
  check("a none block with another member is refused", !parses(recordOf({ kind: "none", status: "" })), { parses: parses(recordOf({ kind: "none", status: "" })) });

  // The profile block, beside both repository shapes. JSON has no undefined, so that one is a record without the block.
  for (const [what, profile] of [["no profile", undefined], ["a null profile", null], ["a profile that is a text", "a".repeat(64)], ["a profile without a digest", {}], ["a digest that is no sha256", { configSha256: "a".repeat(63) }]] as const) {
    const said = [full, NONE].map((repository) => refusal({ ...(recordOf(repository) as object), profile }));
    check(`a record with ${what} is refused by the parse, which names the field`, said.every((text) => /^SeatCheckpointError: .*\bprofile\b/.test(text)), { said });
  }

  // The shape.
  const shape = build("shape", { folder: "present", pointer: true });
  const accepted = parses(recordOf(NONE));
  check("a repository block of { kind: \"none\" } and nothing else parses", accepted, { parses: accepted });
  let listed = -1, undefinedEntries = -1, threw = "none";
  try {
    const files = seatCheckpointFiles(shape.checkpoint);
    listed = files.length;
    undefinedEntries = files.filter((entry) => entry === undefined).length;
  } catch (error) {
    // Printed only if the list throws. At main it does not: the record has a repository object, so its four members read undefined and the list returns holes, which is the undefinedEntries count.
    // The record is built in this cell, so a message names no path and no real id.
    listed = -1;
    threw = error instanceof Error ? `${error.name}: ${error.message}` : "not an error";
  }
  check("the file list of a none seat is its session files and no repository file", listed === 1 && undefinedEntries === 0, { listed, undefinedEntries, threw });

  // The restore of a none seat whose folder is present. The cells after it are graded only where it passed.
  const present = build("present", { folder: "present", pointer: false });
  const presentOutcome = restore(present);
  const siblings = readdirSync(join(present.root, "..")).filter((entry) => entry.startsWith("folder.")).length;
  const folderKept = existsSync(join(present.cwd, "notes.txt")) && readFileSync(join(present.cwd, "notes.txt"), "utf8") === FOLDER_BYTES;
  const restored = presentOutcome === "resolved" && folderKept && siblings === 0;
  check("a none seat whose folder is present restores, leaves the folder as it is and makes no staging or superseded sibling", restored, { outcome: presentOutcome, folderKept, siblings });

  const ABSENT = "a none seat whose folder is absent is refused before anything is placed";
  const PLACED = "a none seat's session pointer is placed where the destination path is absent";
  const SAME = "a none seat's session pointer is accepted where the destination path holds the same bytes";
  const DIFFERENT = "a none seat's session pointer is refused, and the file left as it is, where the destination path holds other bytes";
  if (!restored) {
    for (const line of [ABSENT, PLACED, SAME, DIFFERENT]) unreached(line, "the-none-seat-restore-cell-did-not-pass");
  } else {
    const absent = build("absent", { folder: "absent", pointer: true });
    const absentOutcome = restore(absent);
    const placedEarly = existsSync(join(absent.root, POINTER_PATH));
    check(ABSENT, absentOutcome === "SeatRestoreError" && !existsSync(absent.cwd) && !placedEarly, { outcome: absentOutcome, folderCreated: existsSync(absent.cwd), pointerPlaced: placedEarly });

    const placed = build("placed", { folder: "present", pointer: true });
    const placedOutcome = restore(placed);
    const landed = existsSync(join(placed.root, POINTER_PATH)) && readFileSync(join(placed.root, POINTER_PATH), "utf8") === POINTER_BYTES;
    check(PLACED, placedOutcome === "resolved" && landed, { outcome: placedOutcome, landed });

    const same = build("same", { folder: "present", pointer: true });
    mkdirSync(join(same.root, "sessions"), { recursive: true });
    writeFileSync(join(same.root, POINTER_PATH), POINTER_BYTES);
    const sameOutcome = restore(same);
    check(SAME, sameOutcome === "resolved" && readFileSync(join(same.root, POINTER_PATH), "utf8") === POINTER_BYTES, { outcome: sameOutcome });

    const different = build("different", { folder: "present", pointer: true });
    mkdirSync(join(different.root, "sessions"), { recursive: true });
    const OTHER = `${JSON.stringify({ sessionId: "another-session" })}\n`;
    writeFileSync(join(different.root, POINTER_PATH), OTHER);
    const differentOutcome = restore(different);
    const untouched = readFileSync(join(different.root, POINTER_PATH), "utf8") === OTHER;
    check(DIFFERENT, differentOutcome === "SeatRestoreError" && untouched, { outcome: differentOutcome, untouched });
  }
  console.log(`COUNT not-reached=${notReached}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
