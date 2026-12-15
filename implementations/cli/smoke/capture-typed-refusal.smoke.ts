/**
 * The cut's seat capture when it refuses a seat after the cut is committed (`captureSeatCheckpoints`, implementations/cli/src/commands/down-preserve.ts).
 *
 * The capture runs after the stack is stopped and the journal reads `cut-committed` (down-preserve.ts:433, :472), so a refusal there is not "nothing changed": the stack is
 * stopped and the cut is committed. The ruled outcome is a closed one and never a plain Error: `CommandFailure` with outcome `partial`, code `OPERATION_PARTIAL`, exit 4.
 * Its message begins "the stack is stopped and the cut is committed, but no seat checkpoint was written. " and then carries the seat's own sentence. The refusal leaves every
 * seat's folder and the workspace root as the committed cut has them, writes no checkpoint folder, and leaves the journal at `cut-committed`.
 *
 * Three causes, each with its own one-seat cut: the folder is absent, the path is not a folder, and the folder holds an empty `.git`.
 * Nothing here asserts a remedy line: it is committed only after a retry of a committed cut has been shown to reach the capture and complete.
 * Nothing here covers a cut of two seats where the second is refused: that leaves the first seat's checkpoint, which the staged capture decides.
 *
 * A fourth cut puts an earlier attempt's checkpoints folder, with an entry in it, in place before the refusal and asks that the tree is equal after: a guard for the fix below.
 *
 * Predicted at 212abdff15 (the capture refuses with its own plain error class, not yet typed): per cause the outcome cell and the message cell are RED;
 * the cells for an unchanged tree, no checkpoint folder and the journal at `cut-committed` PASS, because the refusal comes before anything is written. The controls pass.
 * Predicted at 9cbdc281c3 (the staged capture makes the checkpoints parent folder before it captures, and the refusal does not remove it): the tree cell of each of the three
 * causes is RED too, 9 red of 18, and the earlier-attempt cell PASSES, since that folder existed before the call. The fix removes only a folder this call created, and only when empty.
 *
 * Run: pnpm smoke:capture-typed-refusal
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  beginMaintenanceCut,
  exitCode,
  isCommandFailure,
  readMaintenanceJournal,
  recordPreservationManagerCommit,
  releaseMaintenanceLock,
  seatCheckpointDir,
  type MaintenanceResumeDescriptor,
  writeMaintenanceResumeDocument,
} from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { resumeEntry, resumeInventory } from "./_resume-entry.js";
import { captureSeatCheckpoints } from "../src/commands/down-preserve.js";

if (process.platform !== "linux") {
  console.log("GATED the capture runs git and tar in a seat folder; this suite is checked on Linux");
  process.exit(0);
}

const { check, finish } = createSuite();
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cotal-capture-typed-")));
// The capture resolves the seat's connector through the manifest of the configuration folder; a private one holds none, so it resolves nothing and reads no real configuration.
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.COTAL_HOME = join(scratch, "cotal-home");
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const SPACE = "capture_typed";
const FRAME = "the stack is stopped and the cut is committed, but no seat checkpoint was written. ";

/** One line per entry under `start`, with its kind, size and sha256 for a file, sorted; `absent` when nothing is there. Read with lstat, so a link is listed and not followed. */
function treeDigest(start: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const info = lstatSync(full);
      const rel = relative(start, full);
      if (info.isDirectory()) { lines.push(`d ${rel}`); walk(full); }
      else if (info.isFile()) lines.push(`f ${rel} ${info.size} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
      else lines.push(`o ${rel}`);
    }
  };
  try {
    const top = lstatSync(start);
    if (top.isDirectory()) walk(start);
    else lines.push(`f . ${top.size} ${createHash("sha256").update(readFileSync(start)).digest("hex")}`);
  } catch { return "absent"; }
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

interface Cut { readonly root: string; readonly resume: MaintenanceResumeDescriptor; readonly attemptId: string; readonly name: string }

/** A journal at `cut-committed` in a workspace root of its own, holding one retained seat whose folder is `cwd`. */
function committedCut(label: string, cwd: string): Cut {
  const name = `seat-${label}`;
  const attemptId = `cut-${label}`;
  const root = join(scratch, label);
  const store = join(root, ".cotal", "nats");
  mkdirSync(store, { recursive: true });
  const lock = acquireMaintenanceLock(root);
  try {
    const resume = writeMaintenanceResumeDocument(lock, {
      version: 1,
      inventory: resumeInventory(SPACE, [resumeEntry({ space: SPACE, name, cwd, lifecycleUid: mintLifecycleUid(), scratch })]),
      launch: { attemptId, space: SPACE, server: "nats://127.0.0.1:4222", storeDir: store },
    });
    beginMaintenanceCut(lock, { attemptId, space: SPACE, mode: "open", sourcePath: store, resume, launch: { server: "nats://127.0.0.1:4222", storeDir: store } });
    recordPreservationManagerCommit(lock, { operation: "commitPreservation", attemptId, state: "preserved" });
    return { root, resume, attemptId, name };
  } finally {
    releaseMaintenanceLock(lock);
  }
}

interface Refused {
  readonly rejected: boolean;
  readonly typed: boolean;
  readonly outcome: string;
  readonly code: string;
  readonly exit: number | "none";
  readonly framed: boolean;
  readonly namesSeat: boolean;
  readonly treeUnchanged: boolean;
  readonly folderLeft: boolean;
  readonly journal: string;
}

/** The real capture over one committed cut, with the tree of the root and of the seat's path taken before and after. */
async function refused(label: string, cwd: string, sentence: (name: string) => string, options: { earlierCheckpoints?: boolean } = {}): Promise<Refused> {
  const cut = committedCut(label, cwd);
  // A checkpoints folder that held another attempt's capture before this cut: a refusal must leave it, and what it holds, as found.
  if (options.earlierCheckpoints) {
    const earlier = join(dirname(seatCheckpointDir(cut.root, cut.attemptId)), "cut-earlier-attempt", "seat-earlier");
    mkdirSync(earlier, { recursive: true });
    writeFileSync(join(earlier, "checkpoint.json"), "{}\n");
  }
  const before = [treeDigest(cut.root), treeDigest(cwd)];
  let error: unknown;
  let rejected = false;
  try {
    await captureSeatCheckpoints(cut.root, SPACE, cut.attemptId, cut.resume, seatCheckpointDir(cut.root, cut.attemptId), []);
  } catch (caught) {
    rejected = true;
    error = caught;
  }
  const failure = isCommandFailure(error) ? error : undefined;
  const message = error instanceof Error ? error.message : "";
  const after = [treeDigest(cut.root), treeDigest(cwd)];
  return {
    rejected,
    typed: failure !== undefined,
    outcome: failure ? failure.outcome : "not-typed",
    code: failure ? failure.code : "not-typed",
    exit: failure ? exitCode(failure.outcome, failure.code) : "none",
    framed: message.startsWith(FRAME),
    namesSeat: message.includes(sentence(cut.name)),
    treeUnchanged: before.every((digest, index) => digest === after[index]),
    folderLeft: treeDigest(seatCheckpointDir(cut.root, cut.attemptId)) !== "absent",
    journal: readMaintenanceJournal(cut.root)?.state ?? "absent",
  };
}

function grade(what: string, result: Refused): void {
  check(`${what}: the capture rejects with a closed outcome, partial, OPERATION_PARTIAL, exit 4, and not a plain error`,
    result.rejected && result.typed && result.outcome === "partial" && result.code === "OPERATION_PARTIAL" && result.exit === 4,
    { rejected: result.rejected, typed: result.typed, outcome: result.outcome, code: result.code, exit: result.exit });
  check(`${what}: the message begins with the stack-is-stopped sentence and then carries the seat's own sentence`, result.framed && result.namesSeat, { framed: result.framed, namesSeat: result.namesSeat });
  check(`${what}: the workspace root and the seat's path are byte-equal before and after`, result.treeUnchanged, { unchanged: result.treeUnchanged });
  check(`${what}: no checkpoint folder is left`, !result.folderLeft, { left: result.folderLeft });
  check(`${what}: the journal reads cut-committed`, result.journal === "cut-committed", { journal: result.journal });
}

try {
  const control = committedCut("control", join(scratch, "control-folder"));
  check("control: the fixture journal reads cut-committed before the capture", readMaintenanceJournal(control.root)?.state === "cut-committed", { journal: readMaintenanceJournal(control.root)?.state ?? "absent" });
  check("control: two listings of the same tree are equal, and a listing of nothing reads absent", treeDigest(control.root) === treeDigest(control.root) && treeDigest(join(scratch, "nothing-here")) === "absent", { stable: treeDigest(control.root) === treeDigest(control.root) });

  const absent = join(scratch, "no-such-folder");
  grade("an absent folder", await refused("absent", absent, (name) => `seat ${name}: its working folder ${absent} does not exist on this computer, so nothing can be captured from it. Create the folder.`));

  const file = join(scratch, "a-file");
  writeFileSync(file, "a file where the seat's folder should be\n");
  grade("a path that is a file", await refused("file", file, (name) => `seat ${name}: ${file} is not a folder, so nothing can be captured from it. Replace it with a folder.`));

  const damaged = join(scratch, "damaged-folder");
  mkdirSync(join(damaged, ".git"), { recursive: true });
  writeFileSync(join(damaged, "notes.txt"), "a file beside an empty .git\n");
  grade("a folder holding an empty .git", await refused("damaged", damaged, (name) => `seat ${name}: ${damaged} is in or under a folder with a .git entry that git cannot open. Repair or remove that .git entry.`));

  // A checkpoints folder that existed before the refusal is left as found, with its entries. This is a guard: the fix that removes a folder the call created must never remove one it did not.
  const earlierFolder = join(scratch, "earlier-no-such-folder");
  const kept = await refused("earlier", earlierFolder, (name) => `seat ${name}: its working folder ${earlierFolder} does not exist on this computer, so nothing can be captured from it. Create the folder.`, { earlierCheckpoints: true });
  check("an earlier attempt's checkpoints folder and its entries are left as found by a refusal", kept.treeUnchanged && kept.rejected, { unchanged: kept.treeUnchanged, rejected: kept.rejected });
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
