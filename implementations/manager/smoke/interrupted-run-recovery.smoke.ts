/** One recovery loop per released run, and a note that belongs to one space.
 *  Run: pnpm smoke:interrupted-run-recovery */
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { COTAL_LANG_RUN_HOST, RUN_HOST_KIND, registry } from "@cotal-ai/core";
import { spaceSegment } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { RunHosting } from "../src/run-hosting.js";
import {
  interruptedRunRecoveryDir, interruptedRunRecoveryStore, readInterruptedRunRecovery, updateInterruptedRunRecovery, writeInterruptedRunRecovery, type InterruptedRunRecovery,
} from "../src/interrupted-run-recovery.js";

const self = fileURLToPath(import.meta.url);
if (process.argv[2] === "bump") {
  const dir = process.argv[3]!;
  const id = process.argv[4]!;
  for (let step = 0; step < 20; step++) {
    await updateInterruptedRunRecovery(dir, (read) => {
      const epoch = (read.notes.find((note) => note.runId === id)?.epoch ?? 0) + 1;
      return [...read.notes.filter((note) => note.runId !== id), note(id, epoch)];
    });
  }
  process.exit(0);
}

function note(runId: string, epoch = 1, until = Date.now() + 30 * 60_000): InterruptedRunRecovery {
  return { runId, timeout: "30s", holder: "holder", epoch, fencingToken: 1, until };
}

registry.register({
  kind: RUN_HOST_KIND,
  name: COTAL_LANG_RUN_HOST,
  validate: () => ({ ok: true, placements: [] }),
  drive: () => ({ done: new Promise(() => undefined), release() { /* unused */ }, cancel() { /* unused */ } }),
  locate: async () => { throw new Error("unused"); },
  answer: async () => { throw new Error("unused"); },
  locateAccepted: async () => { throw new Error("unused"); },
  amend: async () => { throw new Error("unused"); },
  status: async () => undefined,
  list: async () => [],
} as never);

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "interrupted-recovery-"));
const repo = fileURLToPath(new URL("../../..", import.meta.url));

function hosting(space: string, dir: string, logs: string[]): RunHosting {
  return new RunHosting({
    space,
    servers: "nats://127.0.0.1:1",
    endpoint: "manager",
    instanceId: `instance-${space}`,
    holder: { id: "holder", lifecycleUid: "life" },
    auth: undefined,
    log: (line) => { logs.push(line); },
    stateDir: dir,
  });
}

function ids(dir: string): string[] {
  return readInterruptedRunRecovery(dir).notes.map((row) => row.runId);
}

async function until(label: string, ready: () => boolean, budget = 4_000): Promise<void> {
  const end = Date.now() + budget;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`${label}: waited ${budget}ms`);
    await wait(50);
  }
}

{
  const dir = join(root, ".cotal", spaceSegment("space-loop"));
  mkdirSync(dir, { recursive: true });
  writeInterruptedRunRecovery(dir, [note("run-shared")]);
  const logs: string[] = [];
  const host = hosting("space-loop", dir, logs);
  await Promise.all([host.reconcile(), host.reconcile()]);
  await wait(200);
  const retries = logs.filter((line) => line.includes("retrying automatic recovery"));
  check("two reconciles start one recovery loop", retries.length === 1, logs);
  check("the note survives a second reconcile", ids(dir).includes("run-shared"), ids(dir));
  await host.stop();
}

{
  const dirA = interruptedRunRecoveryDir(root, "space-a");
  const dirB = interruptedRunRecoveryDir(root, "space-b");
  check("two spaces keep separate note directories", dirA !== dirB, [dirA, dirB]);
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeInterruptedRunRecovery(dirA, [note("run-a")]);
  writeInterruptedRunRecovery(dirB, [note("run-b")]);
  const logsA: string[] = [];
  const logsB: string[] = [];
  const hostA = hosting("space-a", dirA, logsA);
  const hostB = hosting("space-b", dirB, logsB);
  await Promise.all([hostA.reconcile(), hostB.reconcile()]);
  await wait(200);
  check("space A recovers only its own run", ids(dirA).join() === "run-a", ids(dirA));
  check("space B recovers only its own run", ids(dirB).join() === "run-b", ids(dirB));
  check("space B does not mention space A's run", !logsB.some((line) => line.includes("run-a")), logsB);
  await hostA.stop();
  await hostB.stop();
}

{
  const dir = join(root, ".cotal", spaceSegment("space-expired"));
  mkdirSync(dir, { recursive: true });
  writeInterruptedRunRecovery(dir, [note("run-old", 1, Date.now() - 1_000)]);
  const logs: string[] = [];
  const host = hosting("space-expired", dir, logs);
  await host.reconcile();
  check("an expired note tells the operator how to resume", logs.some((line) => line.includes("run-old") && line.includes("window ended") && line.includes("cotal run resume")), logs);
  check("an expired note is removed", ids(dir).length === 0, ids(dir));
  check("an expired note does not start a retry", !logs.some((line) => line.includes("retrying automatic recovery")), logs);
  await host.stop();
}

{
  const dir = join(root, ".cotal", spaceSegment("space-corrupt"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "interrupted-run-recovery.json"), "not-json\n", { mode: 0o600 });
  const logs: string[] = [];
  const host = hosting("space-corrupt", dir, logs);
  await host.reconcile();
  check("a corrupt note is logged", logs.some((line) => line.includes("could not read its note") && line.includes("cotal run resume")), logs);
  await host.stop();
}

{
  const dir = join(root, "lock");
  mkdirSync(dir, { recursive: true });
  await Promise.all(["left", "right"].map((id) => new Promise<void>((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", self, "bump", dir, id], { cwd: repo }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${id}: ${stderr || error.message}`));
      else resolve();
    });
  })));
  const notes = readInterruptedRunRecovery(dir).notes;
  check("two processes keep both rows", notes.find((row) => row.runId === "left")?.epoch === 20 && notes.find((row) => row.runId === "right")?.epoch === 20, notes);
}

if (process.getuid && process.getuid() !== 0) {
  for (const blocked of ["file", "directory"] as const) {
    const dir = join(root, `unreadable-${blocked}`);
    const path = join(dir, "interrupted-run-recovery.json");
    writeInterruptedRunRecovery(dir, [note("run-one"), note("run-two")]);
    const before = readFileSync(path, "utf8");
    const logs: string[] = [];
    const host = hosting(`space-unreadable-${blocked}`, dir, logs);
    const addThird = (read: ReturnType<typeof readInterruptedRunRecovery>) => [...read.notes, note("run-three")];
    const target = blocked === "file" ? path : dir;
    const mode = statSync(target).mode & 0o777;
    chmodSync(target, 0o000);
    try {
      const error = await updateInterruptedRunRecovery(dir, addThird).then(() => undefined, (e: NodeJS.ErrnoException) => e);
      check(`updating with an unreadable ${blocked} rejects with EACCES`, error?.code === "EACCES", error);
      check(`updating leaves ${blocked} permissions unchanged`, (statSync(target).mode & 0o777) === 0);
      await host.reconcile();
      check(`reconcile logs the ${blocked} read error`, logs.some((line) => line.includes("could not read its note") && line.includes("EACCES")), logs);
    } finally {
      chmodSync(target, mode);
      await host.stop();
    }
    check(`an unreadable ${blocked} leaves the original note intact`, readFileSync(path, "utf8") === before, ids(dir));
    await updateInterruptedRunRecovery(dir, addThird);
    check(`after restoring ${blocked} access, an update keeps the original notes`, ids(dir).join() === "run-one,run-two,run-three", ids(dir));
  }

  for (const change of ["replace", "remove"] as const) {
    const dir = join(root, `access-lost-${change}`);
    const path = join(dir, "interrupted-run-recovery.json");
    writeInterruptedRunRecovery(dir, [note("run-one"), note("run-two")]);
    const before = readFileSync(path, "utf8");
    try {
      const error = await updateInterruptedRunRecovery(dir, (read) => {
        chmodSync(dir, 0o000);
        return change === "remove" ? [] : [...read.notes, note("run-three")];
      }).then(() => undefined, (e: NodeJS.ErrnoException) => e);
      check(`cannot ${change} notes after losing directory access`, error?.code === "EACCES", error);
      check(`failed ${change} leaves directory permissions unchanged`, (statSync(dir).mode & 0o777) === 0);
    } finally {
      chmodSync(dir, 0o700);
    }
    check(`failed ${change} leaves the original notes intact`, readFileSync(path, "utf8") === before, ids(dir));
  }
}

{
  const dir = join(root, "blocked");
  mkdirSync(dir, { recursive: true });
  writeInterruptedRunRecovery(dir, [note("run-blocked"), note("run-old", 1, Date.now() - 1_000)]);
  const logs: string[] = [];
  const host = hosting("space-write", dir, logs);
  const real = interruptedRunRecoveryStore.write;
  interruptedRunRecoveryStore.write = (target, rows) => {
    if (target === dir) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    real(target, rows);
  };
  try {
    await host.reconcile();
    await until("the rejected write was not logged", () => logs.some((line) => line.includes("run-blocked") && line.includes("could not record its note")));
    await until("recovery did not try again after the rejected write", () => logs.some((line) => line.includes("run-blocked") && line.includes("retrying automatic recovery")), 8_000);
    check("a rejected note write is logged and the retry continues", logs.some((line) => line.includes("run-blocked") && line.includes("could not record its note")) && logs.some((line) => line.includes("run-blocked") && line.includes("retrying automatic recovery")), logs);
  } finally {
    interruptedRunRecoveryStore.write = real;
    await host.stop();
  }
}

finish();
