/**
 * Three edges of the cut's seat checkpoint destination (`captureSeatCheckpoints`, implementations/cli/src/commands/down-preserve.ts), each over a committed cut of the real capture.
 *
 * 1. Move aside. A destination that is not this cut's own complete capture is refused. Moving that folder aside, as the refusal says, lets the next call complete with an entry per seat.
 * 2. Stale staging. A staging folder a killed capture left, named `<destination>.staging-<random>` beside the destination, is removed by the next call. Nothing else is: another attempt's
 *    staging folder, a name that does not match, a plain file with the matching name, and a link with the matching name (its target stays) are left as found.
 * 3. No seat. A cut with no retained seat beside a destination that already holds entries. The cell prints what the capture does and asserts only that it does not publish and does not throw
 *    anything but a refusal; which of the two the ruling wants is not decided here.
 *
 * Not covered: the owner check on a staging folder. A folder owned by another account cannot be made without privilege; the product's check reads the owner from lstat and this suite does not
 * exercise it.
 *
 * Predicted at 46814f209e (the staged capture, no stale cleanup): the controls and the move-aside cell PASS (guard for the sentence's claim); the stale-staging removal cell is RED and its
 * four guards PASS; the no-seat cell prints its word and passes its weak assertion.
 *
 * Run: pnpm smoke:capture-destination-edges
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cotal-capture-edges-")));
// The capture resolves the seat's connector through the manifest of the configuration folder; a private one holds none, so it resolves nothing and reads no real configuration.
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.COTAL_HOME = join(scratch, "cotal-home");
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const SPACE = "capture_edges";
const SERVER = "nats://127.0.0.1:4222";

interface Cut { readonly root: string; readonly resume: MaintenanceResumeDescriptor; readonly destination: string; readonly attemptId: string }

const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function makeRepository(folder: string): void {
  mkdirSync(folder, { recursive: true });
  execFileSync("git", ["init", "-q", folder], { env: cleanEnv() });
  writeFileSync(join(folder, "tracked.txt"), "committed\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=capture", "-c", "user.email=capture@example.invalid", ...args], { cwd: folder, env: cleanEnv() });
  git("add", "tracked.txt");
  git("commit", "-q", "-m", "base");
}

/** A workspace root of its own whose journal is at `cut-committed` and holds `seatNames` retained seats, each over its own repository folder. */
function committedCut(label: string, seatNames: readonly string[]): Cut {
  const attemptId = `cut-${label}`;
  const root = join(scratch, label);
  const store = join(root, ".cotal", "nats");
  mkdirSync(store, { recursive: true });
  const agents = seatNames.map((name) => {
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
    return { root, resume, destination: seatCheckpointDir(root, attemptId), attemptId };
  } finally {
    releaseMaintenanceLock(lock);
  }
}

async function capture(cut: Cut): Promise<{ resolved: boolean; names: string }> {
  try {
    const sealed = await captureSeatCheckpoints(cut.root, SPACE, cut.attemptId, cut.resume, cut.destination, []);
    return { resolved: true, names: sealed.map((seat) => seat.name).join(",") };
  } catch {
    return { resolved: false, names: "" };
  }
}

const entriesBeside = (cut: Cut): string[] => (existsSync(dirname(cut.destination)) ? readdirSync(dirname(cut.destination)) : []).filter((entry) => entry !== basename(cut.destination)).sort();

try {
  // 1. Move aside.
  const aside = committedCut("aside", ["seat-one", "seat-two"]);
  mkdirSync(aside.destination, { recursive: true });
  writeFileSync(join(aside.destination, "left-over.txt"), "a folder from another cut\n");
  const refused = await capture(aside);
  check("control: a destination holding something that is not this cut's capture is refused", !refused.resolved && existsSync(join(aside.destination, "left-over.txt")), { resolved: refused.resolved });
  const parked = join(dirname(aside.destination), "parked-foreign-capture");
  renameSync(aside.destination, parked);
  const next = await capture(aside);
  check("with that folder moved aside, the next call completes with an entry for each seat", next.resolved && next.names === "seat-one,seat-two" && readdirSync(aside.destination).sort().join(",") === "seat-one,seat-two", { resolved: next.resolved, entries: next.names.split(",").filter(Boolean).length });
  check("the folder that was moved aside is untouched", readFileSync(join(parked, "left-over.txt"), "utf8") === "a folder from another cut\n", { intact: existsSync(join(parked, "left-over.txt")) });

  // 2. Stale staging.
  const stale = committedCut("stale", ["seat-one"]);
  const parent = dirname(stale.destination);
  mkdirSync(parent, { recursive: true });
  const name = basename(stale.destination);
  const ours = join(parent, `${name}.staging-abc123`);
  const theirs = join(parent, `cut-other.staging-abc123`);
  const noMatch = join(parent, `${name}.keep-me`);
  const asFile = join(parent, `${name}.staging-file`);
  const asLink = join(parent, `${name}.staging-link`);
  const linkTarget = join(scratch, "link-target");
  for (const folder of [ours, theirs, noMatch, linkTarget]) { mkdirSync(folder); writeFileSync(join(folder, "marker.txt"), "left by a killed capture\n"); }
  writeFileSync(asFile, "a file with the staging name\n");
  symlinkSync(linkTarget, asLink);
  const afterStale = await capture(stale);
  check("control: the capture completes beside the leftovers", afterStale.resolved && afterStale.names === "seat-one", { resolved: afterStale.resolved });
  check("this attempt's own stale staging folder is removed", !existsSync(ours), { removed: !existsSync(ours) });
  check("another attempt's staging folder is left as found", existsSync(join(theirs, "marker.txt")), { left: existsSync(join(theirs, "marker.txt")) });
  check("a folder whose name does not match the staging pattern is left as found", existsSync(join(noMatch, "marker.txt")), { left: existsSync(join(noMatch, "marker.txt")) });
  check("a plain file with the staging name is left as found", existsSync(asFile) && lstatSync(asFile).isFile(), { left: existsSync(asFile) });
  check("a link with the staging name is left as found, and what it points to is intact", lstatSync(asLink).isSymbolicLink() && existsSync(join(linkTarget, "marker.txt")), { link: lstatSync(asLink).isSymbolicLink(), targetIntact: existsSync(join(linkTarget, "marker.txt")) });

  // 3. No retained seat beside a destination that already holds entries.
  const none = committedCut("noseat", []);
  mkdirSync(join(none.destination, "seat-from-another-cut"), { recursive: true });
  const before = readdirSync(none.destination).sort().join(",");
  const result = await capture(none);
  const after = readdirSync(none.destination).sort().join(",");
  console.log(`PRINT no-seat-cut leftover-destination-entries=1 outcome=${result.resolved ? "resolved" : "refused"} entries-after=${after.split(",").filter(Boolean).length} beside=${entriesBeside(none).length}`);
  check("a cut with no seat does not change a destination that already holds entries", before === after && entriesBeside(none).length === 0, { changed: before !== after, beside: entriesBeside(none).length });
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
