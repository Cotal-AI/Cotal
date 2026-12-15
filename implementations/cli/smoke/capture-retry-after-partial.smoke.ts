/**
 * A retry of the same cut after a capture that failed part way (`captureSeatCheckpoints`, implementations/cli/src/commands/down-preserve.ts).
 *
 * The capture visits the retained seats in order. A second `cotal down --preserve-state` reads the same attempt from the journal and calls the same capture over the
 * same destination (down-preserve.ts:221-223, :401, :472). The ruled shape is that nothing is published until every retained seat is captured: a capture that fails at a later seat
 * leaves no destination and no staging folder, so a retry starts clean. This suite builds that state with two retained seats, calls the real capture, repairs the second seat, and calls it again.
 * It uses no stack, no broker and no Manager.
 *
 * The second seat fails because its folder does not exist yet, so the failure does not depend on how a folder that is no repository is handled.
 *
 * Asserted end state: after a failed capture, a retry of the same attempt can complete, so the second call resolves with an entry for each seat.
 * Predicted before the staged capture: the control cell and the setup cells PASS, the cell that nothing is published after the first call FAILs (seat one is sealed in the destination),
 * and the retry cell FAILs with failedAt=destination-exists. After the staged capture all of them pass.
 *
 * Run: pnpm smoke:capture-retry-after-partial
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  beginMaintenanceCut,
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
const scratch = mkdtempSync(join(tmpdir(), "cotal-capture-retry-"));
// No folder above the run's own may be taken for a repository, and no real configuration is read.
process.env.GIT_CEILING_DIRECTORIES = dirname(scratch);
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.COTAL_HOME = join(scratch, "cotal-home");
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const SPACE = "capture_retry";
const SERVER = "nats://127.0.0.1:4222";

interface Seat { readonly name: string; readonly cwd: string }
interface Cut { readonly root: string; readonly resume: MaintenanceResumeDescriptor; readonly attemptId: string; readonly destination: string }

/** A repository folder holding one commit. */
function makeRepository(folder: string): void {
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", folder]);
  writeFileSync(join(folder, "tracked.txt"), "committed\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=capture", "-c", "user.email=capture@example.invalid", ...args], { cwd: folder });
  git("add", "tracked.txt");
  git("commit", "-q", "-m", "base");
}

/** A workspace root of its own whose journal is at `cut-committed` and holds the given retained seats, in order. */
function committedCut(label: string, seats: readonly Seat[]): Cut {
  const attemptId = `cut-${label}`;
  const root = join(scratch, label);
  const store = join(root, ".cotal", "nats");
  mkdirSync(store, { recursive: true });
  const agents = seats.map((seat) => resumeEntry({ space: SPACE, name: seat.name, cwd: seat.cwd, lifecycleUid: mintLifecycleUid(), scratch }));
  const lock = acquireMaintenanceLock(root);
  try {
    const resume = writeMaintenanceResumeDocument(lock, {
      version: 1,
      inventory: resumeInventory(SPACE, agents),
      launch: { attemptId, space: SPACE, server: SERVER, storeDir: store },
    });
    beginMaintenanceCut(lock, { attemptId, space: SPACE, mode: "open", sourcePath: store, resume, launch: { server: SERVER, storeDir: store } });
    recordPreservationManagerCommit(lock, { operation: "commitPreservation", attemptId, state: "preserved" });
    return { root, resume, attemptId, destination: seatCheckpointDir(root, attemptId) };
  } finally {
    releaseMaintenanceLock(lock);
  }
}

interface Outcome { readonly resolved: boolean; readonly names: readonly string[]; readonly failedAt: "none" | "destination-exists" | "other-error" }

/** The real capture over the cut's journal. A failure is reported as a closed word, never as the error's text. */
async function capture(cut: Cut): Promise<Outcome> {
  try {
    const sealed = await captureSeatCheckpoints(cut.root, SPACE, cut.attemptId, cut.resume, cut.destination, []);
    return { resolved: true, names: sealed.map((seat) => seat.name), failedAt: "none" };
  } catch (error) {
    return { resolved: false, names: [], failedAt: error instanceof Error && /destination already exists/.test(error.message) ? "destination-exists" : "other-error" };
  }
}

/** What a capture left in the cut's destination: directories holding a sealed record, staging folders, and any other directory. */
function counts(label: string, cut: Cut): { sealed: number; staging: number; other: number } {
  const entries = existsSync(cut.destination) ? readdirSync(cut.destination) : [];
  const sealed = entries.filter((entry) => existsSync(join(cut.destination, entry, "checkpoint.json"))).length;
  const staging = entries.filter((entry) => entry.startsWith("cotal-seat-capture-")).length;
  const other = entries.length - sealed - staging;
  console.log(`COUNT ${label} sealed=${sealed} staging=${staging} other=${other}`);
  return { sealed, staging, other };
}

try {
  // Control: both folders are repositories, one call, both seats captured. The harness, the journal and two seats work.
  const controlOne = join(scratch, "control-one"), controlTwo = join(scratch, "control-two");
  makeRepository(controlOne);
  makeRepository(controlTwo);
  const control = await capture(committedCut("control", [{ name: "seat-one", cwd: controlOne }, { name: "seat-two", cwd: controlTwo }]));
  check("two repository seats are captured by one call, with an entry for each", control.resolved && control.names.join(",") === "seat-one,seat-two", { resolved: control.resolved, entries: control.names.length, failedAt: control.failedAt });

  // The case: seat one is a repository, seat two's folder is absent.
  const one = join(scratch, "retry-one"), two = join(scratch, "retry-two");
  makeRepository(one);
  const cut = committedCut("retry", [{ name: "seat-one", cwd: one }, { name: "seat-two", cwd: two }]);
  check("seat two's folder is absent before the first call", !existsSync(two), { absent: !existsSync(two) });

  const first = await capture(cut);
  check("the first call rejects, at seat two", !first.resolved && first.failedAt === "other-error", { resolved: first.resolved, failedAt: first.failedAt });
  const afterFirst = counts("after-first-call", cut);
  const stagingBeside = existsSync(dirname(cut.destination)) ? readdirSync(dirname(cut.destination)).filter((entry) => entry !== basename(cut.destination)).length : 0;
  check("a capture that fails at seat two publishes nothing: no destination, no sealed seat and no staging folder beside it",
    !existsSync(cut.destination) && afterFirst.sealed === 0 && afterFirst.staging === 0 && stagingBeside === 0,
    { destination: existsSync(cut.destination), sealed: afterFirst.sealed, staging: afterFirst.staging, beside: stagingBeside });

  if (first.resolved) {
    console.log("NOT REACHED the retry cell: the first call did not reject, so there is no partial capture to retry");
  } else {
    // Repair seat two, then retry the same attempt over the same destination.
    makeRepository(two);
    const second = await capture(cut);
    counts("after-second-call", cut);
    check("after a failed capture, a retry of the same attempt completes, with an entry for each seat",
      second.resolved && second.names.join(",") === "seat-one,seat-two", { resolved: second.resolved, entries: second.names.length, failedAt: second.failedAt });
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
