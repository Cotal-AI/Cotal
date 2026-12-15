/**
 * One rule for a seat checkpoint destination that already exists, applied on both sides of the cut's commit (implementations/cli/src/lib/seat-capture-publish.ts).
 *
 * The ruled shape: `preflightSeatDestination(destination, space, retained)` is the single check. The prepare step calls it while the stack runs, and a foreign or incomplete
 * destination then ends as a refusal, outcome `refused`, code `LIFECYCLE_BLOCKED`, with nothing changed. The capture calls it again after the commit, and the same finding ends as
 * `partial`, `OPERATION_PARTIAL`, exit 4, with every seat's store kept. It returns normally for an absent destination and for this cut's own complete capture.
 *
 * This suite calls the function and the real capture over scratch roots. It starts no stack, so it does not show that the prepare step calls the function, or that the stack keeps running
 * after a refusal there: that needs a suite with a manager, and is not in this file. The signature has `space` because a record names its space and the check compares it.
 * A refusal's sentence is asserted only for the way out ("Move that folder aside."), which the reviewer accepted, and, for a cut that retains no seat, whole: the one clause that cut can reach.
 *
 * A cut that retains no seat beside a destination holding an entry reaches one clause, "an entry names no retained seat". The capture-level cell asserts the partial outcome and that clause by equality,
 * and the function cell asserts the refusal with the same clause. Predicted at 6da283ef16 (a plain Error with the clause "a folder names no retained seat"; no function): the capture-level outcome check
 * is RED (a plain Error, not partial), its clause check is RED, and the two function cells are NOT REACHED.
 *
 * Predicted at 2bc4c13f83 (no such function): the control cell passes, the four cells that call the function are NOT REACHED (neither passed nor failed),
 * the late outcome cell is RED (the capture throws a plain error today) and the late stores-kept cell PASSES. That is 2 passed, 1 failed and 4 not reached.
 *
 * Run: pnpm smoke:capture-destination-preflight
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  beginMaintenanceCut,
  exitCode,
  isCommandFailure,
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
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cotal-capture-preflight-")));
// The capture resolves the seat's connector through the manifest of the configuration folder; a private one holds none, so it resolves nothing and reads no real configuration.
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.COTAL_HOME = join(scratch, "cotal-home");
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const SPACE = "capture_preflight";
const SERVER = "nats://127.0.0.1:4222";
const SEATS = ["seat-one", "seat-two"] as const;
const FRAME = "the stack is stopped and the cut is committed, but no seat checkpoint was written. ";

interface Retained { readonly name: string; readonly lifecycleUid: string; readonly generation: number }
type Preflight = (destination: string, space: string, retained: readonly Retained[]) => void;
interface Cut { readonly root: string; readonly resume: MaintenanceResumeDescriptor; readonly attemptId: string; readonly destination: string; readonly retained: Retained[]; readonly folders: string[] }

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
function committedCut(label: string, names: readonly string[] = SEATS): Cut {
  const attemptId = `cut-${label}`;
  const root = join(scratch, label);
  const store = join(root, ".cotal", "nats");
  mkdirSync(store, { recursive: true });
  const folders: string[] = [];
  const agents = names.map((name) => {
    const cwd = join(scratch, `${label}-${name}`);
    makeRepository(cwd);
    folders.push(cwd);
    return { name, lifecycleUid: mintLifecycleUid(), cwd };
  });
  const lock = acquireMaintenanceLock(root);
  try {
    const resume = writeMaintenanceResumeDocument(lock, {
      version: 1,
      inventory: resumeInventory(SPACE, agents.map((agent) => resumeEntry({ space: SPACE, name: agent.name, cwd: agent.cwd, lifecycleUid: agent.lifecycleUid, scratch }))),
      launch: { attemptId, space: SPACE, server: SERVER, storeDir: store },
    });
    beginMaintenanceCut(lock, { attemptId, space: SPACE, mode: "open", sourcePath: store, resume, launch: { server: SERVER, storeDir: store } });
    recordPreservationManagerCommit(lock, { operation: "commitPreservation", attemptId, state: "preserved" });
    return { root, resume, attemptId, destination: seatCheckpointDir(root, attemptId), retained: agents.map((agent) => ({ name: agent.name, lifecycleUid: agent.lifecycleUid, generation: 0 })), folders };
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

async function capture(cut: Cut): Promise<{ resolved: boolean; error: unknown }> {
  try {
    await captureSeatCheckpoints(cut.root, SPACE, cut.attemptId, cut.resume, cut.destination, []);
    return { resolved: true, error: undefined };
  } catch (error) {
    return { resolved: false, error };
  }
}

/** Run the function and report it as closed facts. */
function call(preflight: Preflight, cut: Cut): { threw: boolean; outcome: string; code: string; exit: number | "none"; wayOut: boolean; message: string } {
  try {
    preflight(cut.destination, SPACE, cut.retained);
    return { threw: false, outcome: "returned", code: "none", exit: "none", wayOut: false, message: "" };
  } catch (error) {
    const failure = isCommandFailure(error) ? error : undefined;
    return {
      threw: true,
      outcome: failure ? failure.outcome : "not-typed",
      code: failure ? failure.code : "not-typed",
      exit: failure ? exitCode(failure.outcome, failure.code) : "none",
      wayOut: error instanceof Error && error.message.includes("Move that folder aside."),
      message: error instanceof Error ? error.message : "",
    };
  }
}

try {
  const mod = (await import("../src/lib/seat-capture-publish.js")) as Record<string, unknown>;
  const preflight = typeof mod.preflightSeatDestination === "function" ? (mod.preflightSeatDestination as Preflight) : undefined;

  const complete = committedCut("complete");
  const first = await capture(complete);
  check("control: the first call captures both seats into the destination", first.resolved && readdirSync(complete.destination).sort().join(",") === SEATS.join(","), { resolved: first.resolved });

  if (preflight === undefined) {
    for (const cell of ["an absent destination returns and creates nothing", "this cut's complete capture returns and changes nothing",
      "a foreign destination is refused as LIFECYCLE_BLOCKED with the way out and changes nothing", "an incomplete destination is refused the same way and changes nothing"])
      console.log(`NOT REACHED ${cell}: preflightSeatDestination is not exported`);
  } else {
    const absent = committedCut("absent");
    const absentCall = call(preflight, absent);
    check("an absent destination returns and creates nothing", !absentCall.threw && treeDigest(absent.destination) === "absent", { outcome: absentCall.outcome });

    const before = treeDigest(complete.destination);
    const completeCall = call(preflight, complete);
    check("this cut's complete capture returns and changes nothing", !completeCall.threw && treeDigest(complete.destination) === before, { outcome: completeCall.outcome });

    const foreign = committedCut("foreign");
    mkdirSync(foreign.destination, { recursive: true });
    writeFileSync(join(foreign.destination, "left-over.txt"), "a folder from another cut\n");
    const foreignBefore = treeDigest(foreign.destination);
    const foreignCall = call(preflight, foreign);
    check("a foreign destination is refused as LIFECYCLE_BLOCKED with the way out and changes nothing",
      foreignCall.outcome === "refused" && foreignCall.code === "LIFECYCLE_BLOCKED" && foreignCall.exit === 2 && foreignCall.wayOut && treeDigest(foreign.destination) === foreignBefore,
      { outcome: foreignCall.outcome, code: foreignCall.code, exit: foreignCall.exit, wayOut: foreignCall.wayOut });

    const incomplete = committedCut("incomplete");
    const built = await capture(incomplete);
    if (built.resolved) rmSync(join(incomplete.destination, SEATS[0]), { recursive: true });
    const incompleteBefore = treeDigest(incomplete.destination);
    const incompleteCall = call(preflight, incomplete);
    check("an incomplete destination is refused the same way and changes nothing",
      built.resolved && incompleteCall.outcome === "refused" && incompleteCall.code === "LIFECYCLE_BLOCKED" && incompleteCall.exit === 2 && incompleteCall.wayOut && treeDigest(incomplete.destination) === incompleteBefore,
      { built: built.resolved, outcome: incompleteCall.outcome, code: incompleteCall.code, exit: incompleteCall.exit });
  }

  // A cut that retains no seat, over a destination that holds an entry: the one clause that cut can reach.
  const NO_SEAT_CLAUSE = "(an entry names no retained seat)";
  const bare = committedCut("bare", []);
  mkdirSync(bare.destination, { recursive: true });
  writeFileSync(join(bare.destination, "left-over.txt"), "an entry in a cut that retains no seat\n");
  const bareBefore = treeDigest(bare.destination);
  const bareResult = await capture(bare);
  const bareFailure = isCommandFailure(bareResult.error) ? bareResult.error : undefined;
  const bareMessage = bareResult.error instanceof Error ? bareResult.error.message : "";
  check("a cut that retains no seat beside a destination holding an entry ends as partial, OPERATION_PARTIAL, exit 4",
    !bareResult.resolved && bareFailure !== undefined && bareFailure.outcome === "partial" && bareFailure.code === "OPERATION_PARTIAL" && exitCode(bareFailure.outcome, bareFailure.code) === 4 && bareMessage.startsWith(FRAME),
    { resolved: bareResult.resolved, typed: bareFailure !== undefined, outcome: bareFailure ? bareFailure.outcome : "not-typed", code: bareFailure ? bareFailure.code : "not-typed" });
  check("that refusal names the clause 'an entry names no retained seat' and the way out, and leaves the destination as found",
    bareMessage.includes(NO_SEAT_CLAUSE) && bareMessage.includes("Move that folder aside.") && treeDigest(bare.destination) === bareBefore,
    { clause: bareMessage.includes(NO_SEAT_CLAUSE) ? "entry" : bareMessage.includes("(a folder names no retained seat)") ? "folder" : "other", wayOut: bareMessage.includes("Move that folder aside."), kept: treeDigest(bare.destination) === bareBefore });
  if (preflight === undefined) console.log("NOT REACHED the function cell for a cut that retains no seat: preflightSeatDestination is not exported");
  else {
    const bareCall = call(preflight, bare);
    check("the function refuses a destination holding an entry when no seat is retained, as LIFECYCLE_BLOCKED, exit 2, with the clause and the way out, and changes nothing",
      bareCall.outcome === "refused" && bareCall.code === "LIFECYCLE_BLOCKED" && bareCall.exit === 2 && bareCall.wayOut && bareCall.message.includes(NO_SEAT_CLAUSE) && treeDigest(bare.destination) === bareBefore,
      { outcome: bareCall.outcome, code: bareCall.code, exit: bareCall.exit, wayOut: bareCall.wayOut, clause: bareCall.message.includes(NO_SEAT_CLAUSE) });
    const emptyHere = committedCut("empty-here", []);
    mkdirSync(emptyHere.destination, { recursive: true });
    const emptyBefore = treeDigest(emptyHere.destination);
    const emptyCall = call(preflight, emptyHere);
    check("the function returns for an empty destination folder when no seat is retained, and changes nothing", !emptyCall.threw && emptyBefore !== "absent" && treeDigest(emptyHere.destination) === emptyBefore, { outcome: emptyCall.outcome, existed: emptyBefore !== "absent" });
  }

  // The same finding after the commit: a destination that appears after any earlier look ends as partial, and every seat's folder is kept.
  const late = committedCut("late");
  mkdirSync(late.destination, { recursive: true });
  writeFileSync(join(late.destination, "left-over.txt"), "appeared after the cut was prepared\n");
  const storesBefore = late.folders.map((folder) => treeDigest(folder));
  const lateBefore = treeDigest(late.destination);
  const lateResult = await capture(late);
  const failure = isCommandFailure(lateResult.error) ? lateResult.error : undefined;
  const message = lateResult.error instanceof Error ? lateResult.error.message : "";
  check("a destination that appears before the capture ends as partial, OPERATION_PARTIAL, exit 4, with the stack-is-stopped sentence",
    !lateResult.resolved && failure !== undefined && failure.outcome === "partial" && failure.code === "OPERATION_PARTIAL" && exitCode(failure.outcome, failure.code) === 4 && message.startsWith(FRAME) && message.includes("Move that folder aside."),
    { resolved: lateResult.resolved, typed: failure !== undefined, outcome: failure ? failure.outcome : "not-typed", code: failure ? failure.code : "not-typed", framed: message.startsWith(FRAME) });
  check("that refusal keeps every seat's folder and the destination as found",
    late.folders.every((folder, index) => treeDigest(folder) === storesBefore[index]) && treeDigest(late.destination) === lateBefore,
    { storesKept: late.folders.every((folder, index) => treeDigest(folder) === storesBefore[index]), destinationKept: treeDigest(late.destination) === lateBefore });
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
