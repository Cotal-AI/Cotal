/**
 * Publishing one cut's seat checkpoints, and reading them back on a retry.
 *
 * Every seat is captured into a staging folder beside the destination, and the destination appears by one rename only after the last seat sealed. A capture that fails at a later seat
 * therefore leaves no destination and no staging folder, so a retry of the same cut starts clean. A retry that finds the destination present reads it as this cut's own finished capture
 * only when its seat folders are the retained seats and every record names the retained seat, its lifecycle and the generation this run loads; otherwise it refuses and changes nothing.
 */
import { lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, fsyncSync, readdirSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { assertSeatCheckpointIntegrity, CommandFailure, loadSeatWriterGeneration, readSeatCheckpoint, type SeatCheckpoint } from "@cotal-ai/workspace";
import { SeatCaptureRefusal } from "./seat-capture-refusal.js";

/** One retained seat of the cut, as the retry compares a published record against it. */
export interface RetainedSeat {
  readonly name: string;
  readonly lifecycleUid: string;
  readonly generation: number;
}

export interface SeatCaptureJob {
  readonly name: string;
  /** Captures this seat into the folder it is given and returns the sealed record. */
  readonly capture: (destination: string) => SeatCheckpoint;
}

function fsyncFolder(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Remove the folders this call created, from `parent` up to `created`, each only while empty. A folder that holds anything is left as found. `created` is what `mkdirSync` returned; when it is not `parent` or a folder above it in the same spelling, nothing is removed. */
function removeCreatedFolders(parent: string, created: string | undefined): void {
  if (created === undefined || (parent !== created && !parent.startsWith(created + sep))) return;
  for (let folder = parent; ; folder = dirname(folder)) {
    try {
      rmdirSync(folder);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return;
      throw error;
    }
    if (folder === created || dirname(folder) === folder) return;
  }
}

/** Remove the staging folders an earlier, killed capture of this destination left beside it. A match is a real folder, found by `lstat` and never through a link, named `<destination>.staging-` and a suffix of letters
 *  and digits, as `mkdtempSync` names it for this destination, and owned by this account. Another destination's folder (the name embeds the destination, so this is a name test and not a check of the attempt), any other name, a file and a link are left as found. Without `process.getuid` nothing is removed. Both callers hold the maintenance lock, so no other capture of this root is running. */
function removeStaleStaging(parent: string, target: string): void {
  if (!process.getuid) return;
  const name = new RegExp(`^${basename(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.staging-[A-Za-z0-9]+$`);
  for (const entry of readdirSync(parent)) {
    if (!name.test(entry)) continue;
    const folder = join(parent, entry);
    const info = lstatSync(folder);
    if (info.isDirectory() && info.uid === process.getuid()) rmSync(folder, { recursive: true, force: true });
  }
}

/** Capture every seat into a staging folder, then publish the destination by one rename. A failure removes the staging folder and the folders this call created, and publishes nothing. */
export function captureStaged(destination: string, jobs: readonly SeatCaptureJob[]): SeatCheckpoint[] {
  if (jobs.length === 0) return [];
  const target = resolve(destination);
  const parent = dirname(target);
  const created = mkdirSync(parent, { recursive: true, mode: 0o700 });
  let staging: string | undefined;
  try {
    removeStaleStaging(parent, target);
    const folder = mkdtempSync(join(parent, `${basename(target)}.staging-`));
    staging = folder;
    const sealed = jobs.map((job) => job.capture(join(folder, job.name)));
    renameSync(folder, target);
    fsyncFolder(parent);
    return sealed;
  } catch (error) {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    removeCreatedFolders(parent, created);
    throw error;
  }
}

const CLAUSES = {
  "destination-not-a-folder": "it is not a folder",
  "destination-seat-missing": "a retained seat has no folder",
  "destination-entry-unretained": "an entry names no retained seat",
  "destination-record-unreadable": "a record cannot be read or fails its own check",
  "destination-record-foreign": "a record belongs to another cut",
} as const;

function refuse(destination: string, reason: keyof typeof CLAUSES): never {
  throw new SeatCaptureRefusal(reason, `seat checkpoint: the checkpoints already in ${destination} are not this cut's complete capture (${CLAUSES[reason]}). Move that folder aside.`);
}

/** The retained seats of a cut, from an inventory's agents, each at the generation this host holds. A load, which claims nothing. */
export function retainedSeats(root: string, space: string, inventory: unknown): RetainedSeat[] {
  const agents = (inventory as { agents?: { name: string; identity: { lifecycleUid: string } }[] } | undefined)?.agents ?? [];
  return agents.map((entry) => ({ name: entry.name, lifecycleUid: entry.identity.lifecycleUid, generation: loadSeatWriterGeneration(root, space, entry.name)?.generation ?? 0 }));
}

/** Whether `destination` holds a folder at all. A link or a file in its place is not a published capture. */
export function publishedDestinationExists(destination: string): boolean {
  try {
    lstatSync(destination);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The records of a published destination that is this cut's own complete capture, in the retained order. Anything else is refused and nothing is changed. */
export function readPublishedCapture(destination: string, space: string, retained: readonly RetainedSeat[]): SeatCheckpoint[] {
  const target = resolve(destination);
  if (!lstatSync(target).isDirectory()) refuse(target, "destination-not-a-folder");
  const present = readdirSync(target).sort();
  const wanted = retained.map((seat) => seat.name).sort();
  if (present.length !== wanted.length || present.some((name, index) => name !== wanted[index]))
    refuse(target, wanted.some((name) => !present.includes(name)) ? "destination-seat-missing" : "destination-entry-unretained");
  return retained.map((seat) => {
    const folder = join(target, seat.name);
    if (!lstatSync(folder).isDirectory()) refuse(target, "destination-seat-missing");
    let record: SeatCheckpoint;
    try {
      record = readSeatCheckpoint(folder);
      assertSeatCheckpointIntegrity(folder, record);
    } catch {
      refuse(target, "destination-record-unreadable");
    }
    if (record.space !== space || record.name !== seat.name || record.lifecycleUid !== seat.lifecycleUid || record.generation !== seat.generation)
      refuse(target, "destination-record-foreign");
    return record;
  });
}

/** Before anything stops: a destination that is not this cut's complete capture is refused with nothing changed. An absent destination and this cut's own complete capture return. */
export function preflightSeatDestination(destination: string, space: string, retained: readonly RetainedSeat[]): void {
  if (!publishedDestinationExists(destination)) return;
  try {
    readPublishedCapture(destination, space, retained);
  } catch (error) {
    if (!(error instanceof SeatCaptureRefusal)) throw error;
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", error.message, {
      target: { destination: resolve(destination) },
      remedy: "after moving that folder aside, repeat `cotal down --preserve-state` from this folder with the same options",
    });
  }
}
