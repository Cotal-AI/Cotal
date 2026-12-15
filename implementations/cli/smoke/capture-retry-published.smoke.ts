/**
 * A retry of the same cut over a checkpoint destination that is already published (`captureSeatCheckpoints`, implementations/cli/src/commands/down-preserve.ts).
 *
 * The ruled rule: a retry that finds `checkpoints/<attempt>` present reads it as this cut's own finished capture only when both hold.
 * (i) The destination's seat folders are the retained seat names, the same set in both directions.
 * (ii) For each retained seat the sealed record's space, name, lifecycleUid and generation equal the retained entry's, with the generation equal to the one this run loads.
 * Then the retry resolves with an entry per seat and writes nothing. Otherwise it refuses and leaves the destination as it found it. It never overwrites a record.
 *
 * Each cell captures a two-seat cut to completion with the real capture, changes the published destination in one way, and calls the capture again on the same journal.
 * No stack, no broker and no Manager. An outcome is printed as a closed word and a count; a refusal's class and sentence are not asserted, because neither is ruled.
 *
 * Predicted at 7ad51e2359 (no staged capture yet): the two control cells PASS and the five other cells are RED. A retry there writes into the published destination before it refuses:
 * the staging folder is made inside the destination (seat-capture.ts:239-240, before the writer at :241 can refuse and before the try that removes it), so every cell that asserts
 * "left as found" reads a changed tree, and the complete cell rejects. The partial cell also reads red because the retry captures the missing seat into the destination.
 * One cell cannot tell those causes apart, and none claims to.
 *
 * Run: pnpm smoke:capture-retry-published
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  beginMaintenanceCut,
  recordPreservationManagerCommit,
  releaseMaintenanceLock,
  seatCheckpointDir,
  SEAT_CHECKPOINT_RECORD,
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
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cotal-capture-published-")));
// The capture resolves the seat's connector through the manifest of the configuration folder; a private one holds none, so it resolves nothing and reads no real configuration.
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.COTAL_HOME = join(scratch, "cotal-home");
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const SPACE = "capture_published";
const SERVER = "nats://127.0.0.1:4222";
const SEATS = ["seat-one", "seat-two"] as const;

interface Cut { readonly root: string; readonly resume: MaintenanceResumeDescriptor; readonly attemptId: string; readonly destination: string }

const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function makeRepository(folder: string): void {
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", folder], { env: cleanEnv() });
  writeFileSync(join(folder, "tracked.txt"), "committed\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=capture", "-c", "user.email=capture@example.invalid", ...args], { cwd: folder, env: cleanEnv() });
  git("add", "tracked.txt");
  git("commit", "-q", "-m", "base");
}

/** A workspace root of its own whose journal is at `cut-committed` and holds the two retained seats, each over its own repository folder. */
function committedCut(label: string): Cut {
  const attemptId = `cut-${label}`;
  const root = join(scratch, label);
  const store = join(root, ".cotal", "nats");
  mkdirSync(store, { recursive: true });
  const agents = SEATS.map((name) => {
    const cwd = join(scratch, `${label}-${name}`);
    makeRepository(cwd);
    return resumeEntry({ space: SPACE, name, cwd, lifecycleUid: mintLifecycleUid(), scratch });
  });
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

/** One digest over every entry under `start` with its kind, size and file hash, read with lstat; `absent` when nothing is there. */
function treeDigest(start: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isDirectory()) { lines.push(`d ${relative(start, full)}`); walk(full); }
      else if (info.isFile()) lines.push(`f ${relative(start, full)} ${info.size} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
      else lines.push(`o ${relative(start, full)}`);
    }
  };
  try { walk(start); } catch { return "absent"; }
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

interface Outcome { readonly resolved: boolean; readonly names: string }

async function capture(cut: Cut): Promise<Outcome> {
  try {
    const sealed = await captureSeatCheckpoints(cut.root, SPACE, cut.attemptId, cut.resume, cut.destination, []);
    return { resolved: true, names: sealed.map((seat) => seat.name).join(",") };
  } catch {
    return { resolved: false, names: "" };
  }
}

/** Entries beside the destination in `checkpoints/`: a staging folder a refused retry left would show here. */
const beside = (cut: Cut): number => readdirSync(dirname(cut.destination)).filter((entry) => join(dirname(cut.destination), entry) !== cut.destination).length;

/** A published, complete destination for a fresh two-seat cut. */
async function published(label: string): Promise<{ cut: Cut; digest: string; ok: boolean }> {
  const cut = committedCut(label);
  const first = await capture(cut);
  return { cut, digest: treeDigest(cut.destination), ok: first.resolved && first.names === SEATS.join(",") && readdirSync(cut.destination).sort().join(",") === SEATS.join(",") };
}

const rewriteRecord = (cut: Cut, seat: string, change: (record: Record<string, unknown>) => void): void => {
  const path = join(cut.destination, seat, SEAT_CHECKPOINT_RECORD);
  const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  change(record);
  writeFileSync(path, JSON.stringify(record, null, 2));
};

/** The retry must refuse and leave everything as it found it: no resolve, the destination's tree unchanged, nothing beside it. */
async function refusedAndUnchanged(cut: Cut): Promise<{ resolved: boolean; unchanged: boolean; beside: number }> {
  const before = treeDigest(cut.destination);
  const retry = await capture(cut);
  return { resolved: retry.resolved, unchanged: treeDigest(cut.destination) === before, beside: beside(cut) };
}

try {
  const control = await published("control");
  check("control: the first call captures both seats, and the destination holds one folder for each", control.ok, { ok: control.ok });
  check("control: two listings of the same tree are equal, and a listing of nothing reads absent", treeDigest(control.cut.destination) === control.digest && treeDigest(join(scratch, "nothing-here")) === "absent", { stable: treeDigest(control.cut.destination) === control.digest });

  // (i) and (ii) both hold: accepted, and nothing is written.
  const complete = await published("complete");
  if (!complete.ok) console.log("NOT REACHED the complete cell: the first call did not publish both seats");
  else {
    const retry = await capture(complete.cut);
    check("a complete destination is accepted: the retry resolves with an entry for each seat and writes nothing",
      retry.resolved && retry.names === SEATS.join(",") && treeDigest(complete.cut.destination) === complete.digest && beside(complete.cut) === 0,
      { resolved: retry.resolved, entries: retry.names.split(",").filter(Boolean).length, unchanged: treeDigest(complete.cut.destination) === complete.digest, beside: beside(complete.cut) });
  }

  // (i) a missing seat folder.
  const partial = await published("partial");
  if (!partial.ok) console.log("NOT REACHED the partial cell: the first call did not publish both seats");
  else {
    rmSync(join(partial.cut.destination, SEATS[0]), { recursive: true });
    const result = await refusedAndUnchanged(partial.cut);
    check("a destination missing its first seat is refused and left as found, never completed", !result.resolved && result.unchanged && result.beside === 0, result);
  }

  // (i) an extra folder.
  const extra = await published("extra");
  if (!extra.ok) console.log("NOT REACHED the extra cell: the first call did not publish both seats");
  else {
    mkdirSync(join(extra.cut.destination, "seat-not-retained"));
    const result = await refusedAndUnchanged(extra.cut);
    check("a destination with a folder no retained seat names is refused and left as found", !result.resolved && result.unchanged && result.beside === 0, result);
  }

  // (ii) a record of another cut: the generation differs.
  const generation = await published("generation");
  if (!generation.ok) console.log("NOT REACHED the generation cell: the first call did not publish both seats");
  else {
    rewriteRecord(generation.cut, SEATS[1], (record) => { record.generation = Number(record.generation) + 1; });
    const result = await refusedAndUnchanged(generation.cut);
    check("a destination whose second record has another generation is refused and left as found", !result.resolved && result.unchanged && result.beside === 0, result);
  }

  // (ii) a record of another cut: the lifecycle differs and the generation is equal.
  const lifecycle = await published("lifecycle");
  if (!lifecycle.ok) console.log("NOT REACHED the lifecycle cell: the first call did not publish both seats");
  else {
    rewriteRecord(lifecycle.cut, SEATS[1], (record) => { record.lifecycleUid = mintLifecycleUid(); });
    const result = await refusedAndUnchanged(lifecycle.cut);
    check("a destination whose second record has another lifecycle and the same generation is refused and left as found", !result.resolved && result.unchanged && result.beside === 0, result);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
