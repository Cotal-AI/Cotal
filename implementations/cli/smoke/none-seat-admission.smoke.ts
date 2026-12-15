/**
 * A none seat (repository block `{ kind: "none" }`, the shape for a seat whose folder is no repository) through the whole seat admission with a recorded claim:
 * `admitAndRestoreSeatCheckpoints` (implementations/cli/src/lib/seat-resume.ts) over a scratch workspace root, reading the seat's writer generation with
 * `loadSeatWriterGeneration` after. No stack, no broker and no Manager.
 *
 * The reviewer's rule 1 for a none seat: a folder that is absent at the destination is refused before custody is claimed. `restoreSeatCheckpoints` runs before the claim
 * (seat-admission.ts:116, the claim at :125-131), and this suite shows it by what the claim holds afterwards, which order alone does not.
 *
 * Each cell is graded only where the step before it was reached. The product does not read the none block yet, so the block is cast where it is built, and a seat the parser
 * refuses prints NOT REACHED for the cells that need it. No fixture step may throw out of this file: a setup that cannot be made prints NOT REACHED too.
 *
 * Nothing printed names a path, a seat or an identity: closed words and counts only. The progress line of the admission is discarded, because it names a path.
 *
 * Predicted at main fc88dbe176: the control cell reads NOT REACHED (the parser refuses the block at seat-checkpoint.ts:348, so admission throws a SeatCheckpointError and claims nothing),
 * the refusal cell reads NOT REACHED, and `COUNT not-reached=2`.
 *
 * Run: pnpm smoke:none-seat-admission
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import { createSeatCheckpointWriter, loadSeatWriterGeneration, seatCheckpointDir, type SeatCheckpoint } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { resumeEntry, resumeInventory } from "./_resume-entry.js";
import { admitAndRestoreSeatCheckpoints } from "../src/lib/seat-resume.js";

const { check, finish } = createSuite();
const scratch = mkdtempSync(join(tmpdir(), "cotal-none-admission-"));
const SPACE = "none_admission";
const ATTEMPT = "cut-one";
const NONE_SEAT = "none-seat";
// The type does not allow the none block yet. This is the one place that says so.
const NONE = { kind: "none" } as unknown as SeatCheckpoint["repository"];
let notReached = 0;
const unreached = (line: string, why: string): void => { notReached++; console.log(`NOT REACHED ${line} (${why})`); };

interface Case { readonly root: string; readonly cwd: string; readonly inventory: unknown }

/** A workspace root of its own holding one sealed none checkpoint. The checkpoint folder is made first, since the writer makes only the seat's own directory. */
function noneCase(label: string, folder: "present" | "absent"): Case {
  const base = join(scratch, label);
  const root = join(base, "root"), cwd = join(base, "folder");
  const checkpoints = seatCheckpointDir(root, ATTEMPT);
  mkdirSync(checkpoints, { recursive: true });
  if (folder === "present") { mkdirSync(cwd, { recursive: true }); writeFileSync(join(cwd, "notes.txt"), "a file in a folder that is no repository\n"); }
  const uid = mintLifecycleUid();
  createSeatCheckpointWriter(join(checkpoints, NONE_SEAT)).seal({
    entry: {}, space: SPACE, name: NONE_SEAT, lifecycleUid: uid, generation: 0, capturedAt: new Date().toISOString(), recencyHorizonMs: 24 * 60 * 60 * 1000,
    profile: { configSha256: "a".repeat(64) }, repository: NONE, session: { continuity: "fresh", store: [] },
  });
  return { root, cwd, inventory: resumeInventory(SPACE, [resumeEntry({ space: SPACE, name: NONE_SEAT, cwd, lifecycleUid: uid, scratch })]) };
}

interface Ran { readonly outcome: string; readonly claimed: number; readonly siblings: number }
const KNOWN = new Set(["SeatCheckpointError", "SeatRestoreError", "Error"]);

/** The whole admission, then what it left: the recorded claim (the generation, -1 for none, -2 for unreadable) and the siblings of the folder (a superseded tree or a staging folder). */
function admit(testCase: Case, label: string): Ran {
  let outcome = "resolved";
  try {
    admitAndRestoreSeatCheckpoints(testCase.root, SPACE, ATTEMPT, {}, testCase.inventory, () => undefined);
  } catch (error) {
    const name = error instanceof Error ? error.name : "other";
    outcome = KNOWN.has(name) ? name : "other";
  }
  let claimed = -2;
  try { claimed = loadSeatWriterGeneration(testCase.root, SPACE, NONE_SEAT)?.generation ?? -1; } catch { claimed = -2; }
  let siblings = -1;
  try { siblings = readdirSync(dirname(testCase.cwd)).filter((entry) => entry.startsWith("folder.")).length; } catch { siblings = -1; }
  console.log(`COUNT ${label} outcome=${outcome} claimed=${claimed} siblings=${siblings}`);
  return { outcome, claimed, siblings };
}

try {
  const CONTROL = "a none seat whose folder is present is admitted and claims generation 1, and its folder is not replaced";
  const ABSENT = "a none seat whose folder is absent is refused and claims nothing";
  let present: Ran | undefined;
  try { present = admit(noneCase("none-present", "present"), "none-seat-folder-present"); } catch { console.log("COUNT none-seat-folder-present setup=failed"); }
  const controlOk = present !== undefined && present.outcome === "resolved" && present.claimed === 1 && present.siblings === 0;
  if (!controlOk) {
    unreached(CONTROL, present === undefined ? "the-fixture-could-not-be-made" : "the-none-block-is-not-read-yet");
    unreached(ABSENT, "the-control-was-not-reached");
  } else {
    check(CONTROL, true, { outcome: present!.outcome, claimed: present!.claimed, siblings: present!.siblings });
    const absentCase = noneCase("none-absent", "absent");
    const absent = admit(absentCase, "none-seat-folder-absent");
    check(ABSENT, absent.outcome !== "resolved" && absent.claimed === -1 && !existsSync(absentCase.cwd), { outcome: absent.outcome, claimed: absent.claimed, folderCreated: existsSync(absentCase.cwd) });
  }
  console.log(`COUNT not-reached=${notReached}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
