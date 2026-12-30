/**
 * The whole path of a preserved resume's seat admission, with a recorded claim: `admitAndRestoreSeatCheckpoints` (implementations/cli/src/lib/seat-resume.ts) over a scratch workspace root,
 * reading the seat's writer generation with `loadSeatWriterGeneration` before and after. No stack, no broker and no Manager.
 *
 * Two questions, with controls so that "nothing was claimed" cannot come from a harness that never could claim:
 *  A retained entry with no lifecycle uid beside a checkpoint that carries one. The match at seat-resume.ts:120-121 passes when the entry has none (`?? ""`, then `if (expected && ...)`).
 *  The cell asks whether anything is admitted, restored or claimed. The Manager's half is `parseResumeControlArgs` on the same document: the parse only, not the launch check, which needs a live Manager and broker.
 *
 *  A persona file that a link replaced after the cut. The Manager refuses it, so the admission must refuse it before the folder is restored and the generation claimed.
 *
 * Nothing printed names a path, a seat or an identity: closed words and counts only. The progress line of the admission is discarded, because it names a path.
 *
 * Predicted at main fc88dbe176: both controls PASS and the cell FAILs (admitted, restored and claimed generation 1). That reading was confirmed by a run.
 * The two older-release cells are GREEN before the product: the admission reads only the fields they carry, and each
 * entry has its uid, so it is admitted and claimed. They stay green after it, which is what they are for.
 *
 * Run: pnpm smoke:admission-whole-path
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import { loadSeatWriterGeneration, seatCheckpointDir } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { resumeEntry } from "./_resume-entry.js";
import { parseResumeControlArgs } from "../../manager/src/resume.js";
import { captureSeatCheckpoint } from "../src/lib/seat-capture.js";
import { admitAndRestoreSeatCheckpoints } from "../src/lib/seat-resume.js";

if (process.platform !== "linux") {
  console.log("GATED the admission restores a git tree with git and tar; this suite is checked on Linux");
  process.exit(0);
}

const { check, finish } = createSuite();
const scratch = mkdtempSync(join(tmpdir(), "cotal-admission-path-"));
// No folder above the run's own may be taken for a repository.
process.env.GIT_CEILING_DIRECTORIES = dirname(scratch);
const SPACE = "admission_path";
const ATTEMPT = "cut-one";
const REPOSITORY_SEAT = "repo-seat";
let notReached = 0;
const unreached = (line: string, why: string): void => { notReached++; console.log(`NOT REACHED ${line} (${why})`); };

/** A repository folder holding one commit. */
function makeRepository(folder: string): void {
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", folder]);
  writeFileSync(join(folder, "tracked.txt"), "committed\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=admission", "-c", "user.email=admission@example.invalid", ...args], { cwd: folder });
  git("add", "tracked.txt");
  git("commit", "-q", "-m", "base");
}

/** The complete entry of `_resume-entry.ts`, which is the entry the Manager's own schema reads, so the Manager's parse refuses it only for what the cell changes. */
const managerEntry = (name: string, cwd: string, lifecycleUid: string | undefined) => resumeEntry({ space: SPACE, name, cwd, lifecycleUid, scratch });
const inventoryOf = (agents: readonly Record<string, unknown>[]) => ({ version: "cotal-manager-resume/v2", space: SPACE, createdAt: new Date().toISOString(), agents });

/** The entry the v0.205.2 Manager's prepare wrote for an open seat (preserved-resume.ts:243-305 at that tag): every field
 *  its resumeEntryOf emits, with the values a plain seat has. Its schema block (resume.ts:8-218) is the same as main's. */
function entryAtV02052(name: string, cwd: string, lifecycleUid: string): Record<string, unknown> {
  return {
    space: SPACE, name, role: "worker",
    identity: { mode: "open", id: "seat_one", lifecycleUid },
    launch: {
      connector: "no-such-connector", runtime: "pty", cwd,
      source: { kind: "persona", ref: "seat-ref", configPath: join(scratch, "no-such-config.json"), configSha256: "a".repeat(64) },
      model: "model-one", subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], capabilities: [],
      events: false, eventPayloads: false, shareTools: [], unresolvedLaunchOptionKeys: [],
    },
    dependencies: [join(scratch, "no-such-config.json")], spawner: "operator", startedAt: new Date().toISOString(),
  };
}

/** The entry the v0.186.0 Manager's prepare wrote (preserved-resume.ts:241-300 at that tag). It differs from v0.205.2's
 *  only in what that tag's schema allowed: no permanent link and no fixed options; the 50-agent cap is not reached. */
function entryAtV01860(name: string, cwd: string, lifecycleUid: string): Record<string, unknown> {
  return {
    space: SPACE, name, role: "worker",
    identity: { mode: "open", id: "seat_one", lifecycleUid },
    launch: {
      connector: "no-such-connector", runtime: "pty", cwd,
      source: { kind: "persona", ref: "seat-ref", configPath: join(scratch, "no-such-config.json"), configSha256: "a".repeat(64) },
      subscribe: ["general"], allowSubscribe: ["general"], events: false,
    },
    dependencies: [join(scratch, "no-such-config.json")], spawner: "operator", startedAt: new Date().toISOString(),
  };
}

interface Case { readonly root: string; readonly cwd: string; readonly name: string; readonly inventory: unknown }

/** A workspace root of its own holding one sealed repository checkpoint, and an inventory whose entry carries the uid, or none. */
function repositoryCase(label: string, entryHasUid: boolean, entryOf: (name: string, cwd: string, uid: string) => Record<string, unknown> = managerEntry, configSha256 = "a".repeat(64)): Case {
  const base = join(scratch, label);
  const root = join(base, "root"), cwd = join(base, "folder");
  mkdirSync(root, { recursive: true });
  makeRepository(cwd);
  const uid = mintLifecycleUid();
  captureSeatCheckpoint(join(seatCheckpointDir(root, ATTEMPT), REPOSITORY_SEAT), {}, { cwd, space: SPACE, name: REPOSITORY_SEAT, lifecycleUid: uid, generation: 0, profile: { configSha256 }, connector: undefined });
  const entry = entryHasUid ? entryOf(REPOSITORY_SEAT, cwd, uid) : managerEntry(REPOSITORY_SEAT, cwd, undefined);
  return { root, cwd, name: REPOSITORY_SEAT, inventory: inventoryOf([entry]) };
}

interface Ran { readonly outcome: "resolved" | "SeatCheckpointError" | "SeatRestoreError" | "Error" | "other"; readonly claimed: number; readonly siblings: number }
const KNOWN = new Set(["SeatCheckpointError", "SeatRestoreError", "Error"]);

/** The whole admission, then what it left: the recorded claim (the generation, or -1 for none, -2 for unreadable) and the siblings of the folder (the superseded tree, a staging folder). */
function admit(testCase: Case, label: string): Ran {
  let outcome: Ran["outcome"] = "resolved";
  try {
    admitAndRestoreSeatCheckpoints(testCase.root, SPACE, ATTEMPT, {}, testCase.inventory, () => undefined);
  } catch (error) {
    const name = error instanceof Error ? error.name : "other";
    outcome = KNOWN.has(name) ? name as Ran["outcome"] : "other";
  }
  let claimed = -2;
  try { claimed = loadSeatWriterGeneration(testCase.root, SPACE, testCase.name)?.generation ?? -1; } catch { claimed = -2; }
  const siblings = readdirSync(dirname(testCase.cwd)).filter((entry) => entry.startsWith("folder.")).length;
  console.log(`COUNT ${label} outcome=${outcome} claimed=${claimed} siblings=${siblings}`);
  return { outcome, claimed, siblings };
}

const parses = (inventory: unknown): "accepted" | "refused" => {
  try { parseResumeControlArgs({ attemptId: ATTEMPT, inventory }); return "accepted"; } catch { return "refused"; }
};

try {
  // The control: an entry that carries the uid is admitted, restored and claimed at generation 1, so a claim can be seen here.
  const withUid = repositoryCase("with-uid", true);
  const controlRan = admit(withUid, "entry-with-uid");
  const controlOk = controlRan.outcome === "resolved" && controlRan.claimed === 1 && controlRan.siblings === 1;
  check("an entry that carries the lifecycle uid is admitted, claims generation 1 and restores its tree", controlOk, { outcome: controlRan.outcome, claimed: controlRan.claimed, siblings: controlRan.siblings });

  // The Manager's parse of the same two documents: the control for the document builder, and the Manager's half of the question.
  const noUid = repositoryCase("no-uid", false);
  const accepted = parses(withUid.inventory), refused = parses(noUid.inventory);
  const parseOk = accepted === "accepted" && refused === "refused";
  console.log(`COUNT manager-parse with-uid=${accepted} no-uid=${refused}`);
  check("the Manager's parse accepts the entry with a uid and refuses the same entry without one", parseOk, { withUid: accepted, noUid: refused });

  const EMPTY = "an entry with no lifecycle uid is refused before anything is restored or claimed";
  if (!controlOk || !parseOk) unreached(EMPTY, "a-control-did-not-pass");
  else {
    const ran = admit(noUid, "entry-without-uid");
    check(EMPTY, ran.outcome !== "resolved" && ran.claimed === -1 && ran.siblings === 0, { outcome: ran.outcome, claimed: ran.claimed, siblings: ran.siblings });
  }

  // Documents an older release wrote are still resumed. Each is green before the product and must stay green after it:
  // the parse and the match must accept every field these releases wrote. Reached only when the control passed, so a
  // harness that cannot admit at all cannot make them read as accepted.
  for (const [release, entryOf] of [["v0.205.2", entryAtV02052], ["v0.186.0", entryAtV01860]] as const) {
    const ACCEPT = `a document shaped as ${release} wrote it is admitted, restored and claimed`;
    if (!controlOk) { unreached(ACCEPT, "the-control-did-not-pass"); continue; }
    const older = repositoryCase(`shape-${release}`, true, entryOf);
    const parsed = parses(older.inventory);
    const ran = admit(older, `shape-${release}`);
    check(ACCEPT, parsed === "accepted" && ran.outcome === "resolved" && ran.claimed === 1 && ran.siblings === 1,
      { parsed, outcome: ran.outcome, claimed: ran.claimed, siblings: ran.siblings });
  }

  // The seat's persona file as the resume finds it. Each has the recorded bytes, so only what stands at the path differs.
  const text = "---\nname: repo-seat\n---\nA seat.\n", digest = createHash("sha256").update(text).digest("hex");
  const personaCase = (label: string, put: (path: string) => void) => repositoryCase(label, true, (name, cwd, uid) => {
    const entry = entryAtV02052(name, cwd, uid), configPath = join(scratch, label, "persona.md");
    put(configPath);
    return { ...entry, launch: { ...(entry.launch as object), source: { kind: "persona", ref: "seat-ref", configPath, configSha256: digest } }, dependencies: [configPath] };
  }, digest);
  const filed = admit(personaCase("persona-file", (path) => writeFileSync(path, text)), "persona-file");
  const filedOk = filed.outcome === "resolved" && filed.claimed === 1 && filed.siblings === 1;
  check("a seat whose persona file still holds the recorded bytes is admitted, restored and claimed", filedOk, filed);
  const LINKED = "a seat whose persona file is now a link to the same bytes is refused before anything is restored or claimed";
  if (!filedOk) unreached(LINKED, "the-control-did-not-pass");
  else {
    const linked = admit(personaCase("persona-link", (path) => { writeFileSync(`${path}.target`, text); symlinkSync(`${path}.target`, path); }), "persona-link");
    check(LINKED, linked.outcome !== "resolved" && linked.claimed === -1 && linked.siblings === 0, linked);
  }

  console.log(`COUNT not-reached=${notReached}`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
