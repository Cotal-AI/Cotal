/**
 * LIVE: a bare `cotal up` that re-enters an attempt an earlier release began refuses a resume document
 * whose agent inventory it cannot act on, before it writes or starts anything.
 *
 * A fresh resume or restore parses the inventory before its journal moves. The attempt here was begun
 * without that parse, so the re-entry is the first reader. Two re-entries are covered: an ordinary
 * resume left at `resume-intent`, and a restore left at `commit-intent`. Each is planted in this
 * process through the workspace's own maintenance writers over a store a real `cotal up` made, and
 * the same plant with a valid empty inventory is its control, so a refusal there is a broken plant.
 *
 * Each refused cell reads the refusal's code, sentence and remedy, the journal bytes and state, whether
 * a listener proof was bound, and whether the cut's server answered at any poll during the run.
 *
 * Sandboxes COTAL_HOME under a scratch base with proven-clean `.cotal` ancestry; kills only its own
 * children. Needs `nats-server` on PATH.
 * Run: pnpm smoke:up-reentry-inventory:live
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { isReachable } from "@cotal-ai/core";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, type SmokeSandboxAnchor } from "@cotal-ai/smoke-kit";
import { makeScratch, assertScratchHeld } from "../../../bin/smoke/_scratch.js";

const scratch = makeScratch("cotal-up-reentry-inventory-");
const home = mkdtempSync(join(scratch, "home-"));
const configDir = join(home, "xdg");
process.env.COTAL_HOME = home;

const {
  acquireMaintenanceLock, beginMaintenanceCut, beginOrdinaryResume, bindRestoreTarget, completeMaintenanceCut, prepareAlternateRestore,
  recordPreservationManagerCommit, releaseMaintenanceLock, writeMaintenanceResumeDocument, writeRestoreCommitIntent,
} = await import("@cotal-ai/workspace");
type JsonValue = import("@cotal-ai/workspace").JsonValue;

const WT = resolvePath(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX = join(WT, "node_modules", ".bin", "tsx");
const REMEDY = "Restore the exact resume document before using this maintenance cut.";
const UNIDENTIFIED = `Retained agent "seat-a" has no recorded identity, so it cannot be resumed. No retained agent was started.`;
const UNREADABLE = "The resume document kept with this maintenance cut does not hold a readable agent inventory, so its retained agents cannot be resumed. No retained agent was started.";

const suite = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The ambient environment with every `COTAL_` key stripped, then this smoke's sandbox put back. */
const baseEnv = (() => {
  const copy = { ...process.env };
  for (const key of Object.keys(copy)) if (key.startsWith("COTAL_")) delete copy[key];
  return { ...copy, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
})();

interface Root { dir: string; sandbox: SmokeSandboxAnchor; space: string; server: string; journal: string }

interface Run { status: number | null; stdout: string; stderr: string }

/** `cotal <args>` in a root, the way an operator runs it, without blocking the event loop. */
function run(root: Root, args: string[]): Promise<Run> {
  const options = { cwd: root.dir, env: baseEnv };
  assertSmokeSandboxDown(root.sandbox, args, options);
  return new Promise((resolve) => {
    const child = spawn(TSX, [CLI, ...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

/** Runs `cotal up --detach` in a root while polling the cut's server every 100 ms. */
async function upWatched(root: Root): Promise<Run & { answered: boolean }> {
  let answered = false, done = false;
  const poll = (async () => {
    while (!done) {
      if (await isReachable(root.server, { timeoutMs: 80 })) answered = true;
      await sleep(100);
    }
  })();
  const result = await run(root, ["up", "--detach"]);
  done = true;
  await poll;
  return { ...result, answered };
}

/** A root whose `.cotal/nats` is a stopped store a real `cotal up` made. */
async function newRoot(name: string): Promise<Root> {
  const dir = mkdtempSync(join(scratch, `${name}-`));
  mkdirSync(join(dir, ".cotal"), { recursive: true });
  assertScratchHeld(dir, `${name} root`);
  const root = {
    dir, sandbox: recordSmokeSandbox({ root: dir, cotalHome: home, xdgConfigHome: configDir }),
    space: `reentry_${name}`, server: `nats://127.0.0.1:${await freePort()}`, journal: join(dir, ".cotal", "maintenance", "v1", "journal.json"),
  };
  const boot = await run(root, ["up", "--detach", "--open", "--space", root.space, "--server", root.server]);
  if (boot.status !== 0) throw new Error(`${name}: the store's own up exited ${boot.status}: ${(boot.stdout + boot.stderr).slice(-1200)}`);
  const stop = await run(root, ["down", "--yes"]);
  if (stop.status !== 0) throw new Error(`${name}: the store's own down exited ${stop.status}: ${(stop.stdout + stop.stderr).slice(-1200)}`);
  return root;
}

const nonce = () => randomUUID().replaceAll("-", "");

/** A completed cut of the root's store with the given inventory; returns the lock still held. */
function plantCut(root: Root, inventory: JsonValue) {
  const lock = acquireMaintenanceLock(root.dir);
  const attemptId = `preserve-${nonce()}`;
  const resume = writeMaintenanceResumeDocument(lock, { version: 1, inventory, launch: { runtime: "pty", server: root.server } });
  beginMaintenanceCut(lock, { attemptId, space: root.space, mode: "open", sourcePath: join(root.dir, ".cotal", "nats"), resume, launch: { server: root.server } });
  const managerCommit = { operation: "commitPreservation" as const, attemptId, state: "preserved" as const };
  recordPreservationManagerCommit(lock, managerCommit);
  completeMaintenanceCut(lock, { attemptId, observedAt: new Date().toISOString(), managerCommit, stopped: { manager: true, broker: true, localProcesses: true }, listener: { endpoint: root.server, unreachable: true } });
  return lock;
}

/** An ordinary resume an earlier release began and left at `resume-intent`, with no listener bound. */
function plantResume(root: Root, inventory: JsonValue): void {
  const lock = plantCut(root, inventory);
  try {
    const attemptId = `resume-${randomUUID()}`, serverNonce = nonce();
    beginOrdinaryResume(lock, { attemptId, launch: {
      server: root.server, storeDir: join(root.dir, ".cotal", "nats"), runtime: "pty", detached: true, serverName: `${attemptId}-${serverNonce}`, serverNonce,
    } });
  } finally { releaseMaintenanceLock(lock); }
}

/** A restore an earlier release began and left at `commit-intent`, with no listener bound and no label seal recorded. */
function plantRestore(root: Root, inventory: JsonValue, selection: "full" | "registry"): void {
  const lock = plantCut(root, inventory);
  try {
    const attemptId = `restore-${randomUUID()}`, serverNonce = nonce(), target = join(root.dir, "restored");
    prepareAlternateRestore(lock, { attemptId, targetPath: target, claim: { deadline: new Date(Date.now() + 60_000).toISOString() }, selection });
    cpSync(join(root.dir, ".cotal", "nats"), target, { recursive: true });
    bindRestoreTarget(lock);
    writeRestoreCommitIntent(lock, {
      server: root.server, host: "127.0.0.1", runtime: "pty", detached: true, restoreOnly: selection, restoredStreams: [],
      serverName: `${attemptId}-${serverNonce}`, serverNonce, listenerSpawn: "not-started",
    });
  } finally { releaseMaintenanceLock(lock); }
}

/** Stops whatever a cell started in its root. */
async function teardown(root: Root): Promise<void> {
  try { await run(root, ["down", "--yes"]); } catch { /* best effort */ }
  await sleep(500);
  const cotal = join(root.dir, ".cotal");
  for (const name of existsSync(cotal) ? readdirSync(cotal).filter((n) => /^(nats|manager|delivery)\.([^.]+\.)?pid$/.test(n)) : []) {
    const pid = Number.parseInt(readFileSync(join(cotal, name), "utf8").trim(), 10);
    if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** The journal, or `consumed` once a completed resume has removed it. */
const journalOf = (root: Root): { state?: string; listenerProof?: unknown } =>
  existsSync(root.journal) ? JSON.parse(readFileSync(root.journal, "utf8")) : { state: "consumed" };

/** A refused re-entry: refused by its sentence before anything was written or started. */
async function refusedCell(label: string, root: Root, sentence: string, plant: () => void): Promise<void> {
  console.log(`\n${label}`);
  plant();
  const before = readFileSync(root.journal);
  const state = journalOf(root).state;
  const result = await upWatched(root);
  const lines = result.stderr.split("\n").map((line) => line.trim());
  const after = journalOf(root);
  const seen = { status: result.status, state: after.state, stderr: result.stderr.slice(0, 400) };
  suite.check(`${label}: refused LIFECYCLE_BLOCKED with its sentence and remedy`,
    result.status === 2 && result.stderr.includes("LIFECYCLE_BLOCKED") && lines.includes(sentence) && lines.includes(REMEDY), seen);
  suite.check(`${label}: the journal bytes are unchanged`, existsSync(root.journal) && readFileSync(root.journal).equals(before), seen);
  suite.check(`${label}: the journal stays ${state}`, after.state === state, seen);
  suite.check(`${label}: no listener proof was bound`, after.listenerProof === undefined, seen);
  suite.check(`${label}: the cut's server answered at no poll`, !result.answered, seen);
}

/** A control: the same plant with a valid inventory completes. */
async function controlCell(label: string, root: Root, plant: () => void, settled: readonly string[]): Promise<void> {
  console.log(`\n${label}`);
  plant();
  const result = await upWatched(root);
  const after = journalOf(root);
  const seen = { status: result.status, state: after.state, log: `${result.stdout}${result.stderr}`.slice(-1200) };
  suite.check(`${label}: up exited 0`, result.status === 0, seen);
  suite.check(`${label}: the journal reached ${settled.join(" or ")}`, settled.includes(after.state ?? ""), seen);
}

const valid = (root: Root): JsonValue => ({ version: "cotal-manager-resume/v2", space: root.space, createdAt: new Date().toISOString(), agents: [] });
const unidentified = (root: Root): JsonValue => ({
  version: "cotal-manager-resume/v2", space: root.space, createdAt: new Date().toISOString(),
  agents: [{
    space: root.space, name: "seat-a", identity: { mode: "open", id: "seat_a" },
    launch: { connector: "none", runtime: "pty", cwd: join(root.dir, "seat"), source: { kind: "persona", ref: "seat-ref", configPath: join(root.dir, "seat.json"), configSha256: "a".repeat(64) }, allowSubscribe: [] },
    dependencies: [], spawner: "smoke", startedAt: new Date().toISOString(),
  }],
});

const cells: [string, (root: Root) => Promise<void>][] = [
  ["c1", (r) => controlCell("C1 control: an ordinary resume re-entry with a valid inventory completes", r, () => plantResume(r, valid(r)), ["consumed"])],
  ["r1", (r) => refusedCell("R1 an ordinary resume re-entry over an entry with no lifecycle uid", r, UNIDENTIFIED, () => plantResume(r, unidentified(r)))],
  ["r2", (r) => refusedCell("R2 an ordinary resume re-entry over an inventory with no version", r, UNREADABLE, () => plantResume(r, { agents: [] }))],
  ["r3", (r) => refusedCell("R3 a registry restore re-entry over an entry with no lifecycle uid", r, UNIDENTIFIED, () => plantRestore(r, unidentified(r), "registry"))],
  ["r4", (r) => refusedCell("R4 a full restore re-entry over an entry with no lifecycle uid", r, UNIDENTIFIED, () => plantRestore(r, unidentified(r), "full"))],
  ["c2", (r) => controlCell("C2 control: a full restore re-entry with a valid inventory completes", r, () => plantRestore(r, valid(r), "full"), ["active"])],
];

try {
  for (const [name, cell] of cells) {
    const root = await newRoot(name);
    try { await cell(root); } finally { await teardown(root); }
  }
} catch (e) {
  console.error("  ✗ FAIL:", (e as Error).message);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
suite.finish();
