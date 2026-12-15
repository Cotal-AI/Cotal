/**
 * How the cut's seat capture tells a folder that is no repository from a folder it cannot read as one (`captureSeatCheckpoints`, implementations/cli/src/commands/down-preserve.ts).
 *
 * The ruled rule: the capture records `{ kind: "none" }` only when git says there is no repository (exit 128) and no `.git` entry exists in the folder or any ancestor. A `.git`
 * that git cannot open, a missing git, or a folder that is absent is a refusal, and a refusal records nothing. Every `GIT_` variable is dropped from the environment of the
 * capture's children, so a `GIT_DIR` left in the environment of the cut cannot make a folder answer for another repository.
 *
 * Each in-process cell builds a `cut-committed` journal the way capture-no-repository-seat.smoke.ts does and calls the real `captureSeatCheckpoints`. The environment cells run
 * `captureSeatCheckpoint` in a child process the suite starts, so no variable is set in the suite's own process.
 * Nothing asserts a refusal's class or sentence: neither is ruled yet. A refusal is asserted by what it leaves: no result for the seat, no `none`, no checkpoint directory.
 *
 * Predicted at 71adbb20ac (the none shape is in, the capture is not): RED the plain folder, the absent folder and both environment cells;
 * PASS the empty `.git` in the folder, the empty `.git` in an ancestor and the emptied `PATH` over a repository. Those three are guards: the capture throws there today and must keep
 * refusing once it can record none. All controls pass.
 *
 * Run: pnpm smoke:capture-classification
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { mintLifecycleUid } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  beginMaintenanceCut,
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
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cotal-capture-class-")));
// The capture resolves the seat's connector through the manifest of the configuration folder; a private one holds none, so it resolves nothing and reads no real configuration.
process.env.XDG_CONFIG_HOME = join(scratch, "config");
process.env.COTAL_HOME = join(scratch, "cotal-home");
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });

const SPACE = "capture_class";
const entryFor = (cwd: string, name: string) => resumeEntry({ space: SPACE, name, cwd, lifecycleUid: mintLifecycleUid(), scratch });

interface Outcome {
  readonly resolved: boolean;
  readonly kind: "none" | "git" | "no-entry";
  readonly namesFolder: boolean;
  readonly mentionsGit: boolean;
  readonly left: boolean;
}

/** A journal at `cut-committed` in a workspace root of its own holding one retained seat, then the real capture over it. `pathEmpty` empties PATH in this process around the capture call only. */
async function captured(label: string, cwd: string, options: { pathEmpty?: boolean } = {}): Promise<Outcome> {
  const name = `seat-${label}`;
  const attemptId = `cut-${label}`;
  const root = join(scratch, label);
  const store = join(root, ".cotal", "nats");
  mkdirSync(store, { recursive: true });
  const lock = acquireMaintenanceLock(root);
  let resume: MaintenanceResumeDescriptor;
  try {
    resume = writeMaintenanceResumeDocument(lock, {
      version: 1,
      inventory: resumeInventory(SPACE, [entryFor(cwd, name)]),
      launch: { attemptId, space: SPACE, server: "nats://127.0.0.1:4222", storeDir: store },
    });
    beginMaintenanceCut(lock, { attemptId, space: SPACE, mode: "open", sourcePath: store, resume, launch: { server: "nats://127.0.0.1:4222", storeDir: store } });
    recordPreservationManagerCommit(lock, { operation: "commitPreservation", attemptId, state: "preserved" });
  } finally {
    releaseMaintenanceLock(lock);
  }
  if (readMaintenanceJournal(root)?.state !== "cut-committed") throw new Error(`fixture ${label}: the journal is not cut-committed`);
  const outcome = { resolved: false, kind: "no-entry" as Outcome["kind"], namesFolder: false, mentionsGit: false };
  const savedPath = process.env.PATH;
  try {
    if (options.pathEmpty) process.env.PATH = "";
    const sealed = await captureSeatCheckpoints(root, SPACE, attemptId, resume, seatCheckpointDir(root, attemptId), []);
    outcome.resolved = true;
    const seat = sealed.find((one) => one.name === name);
    if (seat) outcome.kind = "kind" in seat.repository ? "none" : "git";
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    outcome.namesFolder = message.includes(cwd);
    outcome.mentionsGit = /\bgit\b/i.test(message.split(cwd).join(""));
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
  return { ...outcome, left: existsSync(join(seatCheckpointDir(root, attemptId), name)) };
}

/** `captureSeatCheckpoint` for one folder in a child process whose environment holds `GIT_DIR`. The result is a closed fact. */
function capturedUnder(label: string, cwd: string, gitDir: string): { kind: "none" | "git" | "error"; base?: string } {
  const script = `
    const { captureSeatCheckpoint } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/lib/seat-capture.ts")).href)});
    const { mintLifecycleUid } = await import("@cotal-ai/core");
    const sealed = captureSeatCheckpoint(process.env.CLASS_DESTINATION, { name: "seat" }, {
      cwd: process.env.CLASS_CWD, space: "capture_class", name: "seat", lifecycleUid: mintLifecycleUid(), generation: 0,
      profile: { configSha256: "a".repeat(64) }, connector: undefined,
    });
    console.log(JSON.stringify("kind" in sealed.repository ? { kind: "none" } : { kind: "git", base: sealed.repository.base }));
  `;
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir, CLASS_CWD: cwd, CLASS_DESTINATION: join(scratch, label, "checkpoint") };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
  env.COTAL_HOME = join(scratch, "cotal-home");
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: join(import.meta.dirname, ".."),
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  try {
    const parsed = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "") as { kind: "none" | "git"; base?: string };
    return parsed;
  } catch {
    return { kind: "error" };
  }
}

const hasGitEntry = (start: string): boolean => {
  for (let dir = start; ; dir = dirname(dir)) {
    try { lstatSync(join(dir, ".git")); return true; } catch { /* absent here */ }
    if (dirname(dir) === dir) return false;
  }
};

const gitIn = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=capture", "-c", "user.email=capture@example.invalid", ...args], { cwd, encoding: "utf8", env: cleanEnv() }).trim();
const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

try {
  const noGitKeys = Object.keys(process.env).filter((key) => key.startsWith("GIT_")).length;
  const noGitAbove = !hasGitEntry(scratch);
  check("control: the suite's own environment holds no GIT_ variable", noGitKeys === 0, { gitKeys: noGitKeys });
  check("control: no .git entry exists in the scratch folder or any folder above it", noGitAbove, { found: !noGitAbove });
  if (noGitKeys !== 0 || !noGitAbove) {
    console.log("NOT REACHED every capture cell: the environment is not clean, so no cell can be read");
  } else {
    // A real repository, and a second one the environment cells point GIT_DIR at.
    const repo = join(scratch, "repo-folder"), other = join(scratch, "other-repo");
    for (const [folder, message] of [[repo, "base of the seat"], [other, "base of another repository"]] as const) {
      mkdirSync(folder, { recursive: true });
      execFileSync("git", ["init", "-q", folder], { env: cleanEnv() });
      writeFileSync(join(folder, "tracked.txt"), `${message}\n`);
      gitIn(folder, "add", "tracked.txt");
      gitIn(folder, "commit", "-q", "-m", message);
    }
    const repoHead = gitIn(repo, "rev-parse", "HEAD"), otherHead = gitIn(other, "rev-parse", "HEAD");
    check("control: the two repositories have different heads", repoHead !== otherHead, { distinct: repoHead !== otherHead });

    const plain = join(scratch, "plain-folder");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "notes.txt"), "a file in a folder that is no repository\n");
    const plainExit = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: plain, env: cleanEnv() }).status;
    check("control: git itself answers 128 in the plain folder", plainExit === 128, { exit: plainExit ?? "signal" });
    const control = await captured("repo", repo);
    check("control: a repository folder is captured by the same call, as a repository", control.resolved && control.kind === "git", { resolved: control.resolved, kind: control.kind });

    const none = await captured("plain", plain);
    check("a folder with no .git anywhere is captured, and its entry says none", none.resolved && none.kind === "none", { resolved: none.resolved, kind: none.kind });

    const damaged = join(scratch, "damaged-folder");
    mkdirSync(join(damaged, ".git"), { recursive: true });
    const damagedExit = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: damaged, env: cleanEnv() }).status;
    check("control: git itself fails in the folder with the empty .git", damagedExit !== 0 && damagedExit !== null, { exit: damagedExit ?? "signal" });
    const empty = await captured("damaged", damaged);
    check("a folder holding an empty .git is refused: no result, never none, no checkpoint left", !empty.resolved && empty.kind !== "none" && !empty.left, { resolved: empty.resolved, kind: empty.kind, left: empty.left });

    const inner = join(scratch, "outer", "inner");
    mkdirSync(inner, { recursive: true });
    mkdirSync(join(scratch, "outer", ".git"));
    const ancestor = await captured("ancestor", inner);
    check("a folder whose ancestor holds an empty .git is refused the same way", !ancestor.resolved && ancestor.kind !== "none" && !ancestor.left, { resolved: ancestor.resolved, kind: ancestor.kind, left: ancestor.left });

    const missing = await captured("no-git", repo, { pathEmpty: true });
    check("with PATH emptied, a repository folder is refused, and the refusal names git", !missing.resolved && missing.mentionsGit && !missing.left, { resolved: missing.resolved, namesGit: missing.mentionsGit, left: missing.left });

    const absent = join(scratch, "no-such-folder");
    const gone = await captured("absent", absent, { pathEmpty: true });
    check("an absent folder is refused before git runs: with PATH emptied the refusal names the folder and not git", !gone.resolved && gone.namesFolder && !gone.mentionsGit && !gone.left, { resolved: gone.resolved, namesFolder: gone.namesFolder, namesGit: gone.mentionsGit, left: gone.left });

    const otherGitDir = join(other, ".git");
    const plainUnder = capturedUnder("env-plain", plain, otherGitDir);
    check("with GIT_DIR naming another repository in the environment, a plain folder reads none", plainUnder.kind === "none", { kind: plainUnder.kind });
    const repoUnder = capturedUnder("env-repo", repo, otherGitDir);
    check("with GIT_DIR naming another repository in the environment, a repository folder captures its own head", repoUnder.kind === "git" && repoUnder.base === repoHead, { kind: repoUnder.kind, ownHead: repoUnder.base === repoHead, otherHead: repoUnder.base === otherHead });
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
  finish();
}
