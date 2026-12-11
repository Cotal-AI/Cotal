import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir } from "./cotal-home.js";
import { readUpdateRecovery, type UpdateRecovery } from "./updates.js";
import { acquireLock, inspectLock, processStartToken, WaitBudget, type HeldLock } from "./advisory-lock.js";
import { nativeWin32CreationToken } from "./win32-process.js";
import { liveWindowsUpdateClosureOwner } from "./update-closure-win32.js";
import { foreignUpdateInstallation } from "./connector-retention.js";
import { probeLiveness } from "./liveness.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { protectedLocalDirectory } from "./protected-records.js";

const ownerStart = (pid: number) => {
  if (process.platform !== "win32") return processStartToken(pid);
  const token = nativeWin32CreationToken(pid);
  if (!token) throw new Error("the Windows update owner creation token is unreadable");
  return token;
};

const OWNER = "COTAL_UPDATE_CLOSURE_OWNER";
const NONCE = "COTAL_UPDATE_CLOSURE_NONCE";
const START = "COTAL_UPDATE_CLOSURE_START";
let held: HeldLock | undefined;
let references = 0;
/** Whether `held` was taken by a local launch, which passes another installation's proven abandoned
 *  update that a strict claim refuses. */
let heldForLaunch = false;
/** The hold the current async context descends from, see {@link runInClosureHold}. */
const operation = new AsyncLocalStorage<HeldLock>();
const lockPath = () => join(homeCotalDir(), ".update-closure.lock");

const interruptedUpdate = () => new Error("an interrupted update needs restoration; run `cotal update --self`");

function abandonedForeignUpdate(record: UpdateRecovery): boolean {
  try {
    if (process.platform !== "linux" && process.platform !== "darwin") return false;
    const owner = record.owner;
    if (!owner?.start || !owner.nonce || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
    if (probeLiveness(owner.pid) !== "dead") {
      const start = processStartToken(owner.pid);
      if (!start || start === owner.start) return false;
    }
    protectedLocalDirectory(homeCotalDir());
    const bytes = readLocalRecordSource(join(homeCotalDir(), "update-recovery.json"), 256 * 1024, true);
    return !!bytes && JSON.stringify(JSON.parse(bytes.toString("utf8"))) === JSON.stringify(record) && foreignUpdateInstallation(record);
  } catch { return false; }
}

/** Wait without acquiring on read-only boot gates. A wait on another command's installation change
 *  says so after one second, so a command that prints nothing yet is not mistaken for a hang. */
export function waitForUpdateClosure(): boolean {
  return waitForClosure();
}

/** A local launch can pass foreign recovery only when its own connectors need no writes. */
export function waitForLocalLaunchClosure(ready: () => boolean): boolean {
  return waitForClosure(ready);
}

function waitForClosure(ready?: () => boolean): boolean {
  const wait = closureWait(ready);
  let step = wait.next();
  while (!step.done) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, step.value);
    step = wait.next();
  }
  return step.value;
}

const CLOSURE_POLL_MS = 25;
const CLOSURE_LOCK_OPTIONS = { label: "a closure writer", waitMs: 300_000 };

/** Each bound counts only the time this wait spent pausing ({@link WaitBudget}), so a computer that
 *  sleeps during the wait does not spend it. */
function* closureWait(ready?: () => boolean, acquire?: () => boolean): Generator<number, boolean> {
  let waitedForUpdate = false;
  const overall = new WaitBudget(CLOSURE_LOCK_OPTIONS.waitMs, CLOSURE_POLL_MS);
  let update: WaitBudget | undefined;
  let restore: WaitBudget | undefined;
  let announced = false;
  let announcedWriter = false;
  /** One pause, charged to every bound that is running. */
  function* pause(): Generator<number, void> {
    const started = Date.now();
    yield CLOSURE_POLL_MS;
    const ended = Date.now();
    for (const budget of [overall, update, restore]) budget?.charge(CLOSURE_POLL_MS, started, ended);
  }
  for (;;) {
    const current = inspectLock(lockPath());
    const record = readUpdateRecovery();
    if (current.state !== "active") {
      if (record && record.phase !== "verified-ready") {
        if (!ready || !abandonedForeignUpdate(record) || !ready()) throw interruptedUpdate();
        if (inspectLock(lockPath()).state === "active") continue;
        if (JSON.stringify(readUpdateRecovery()) !== JSON.stringify(record)) throw interruptedUpdate();
      }
      if (!acquire || acquire()) return waitedForUpdate;
      if (overall.remaining() <= 0) throw new Error("could not acquire the Cotal installation lock within 300 seconds; retry after the active command finishes");
      yield* pause();
      continue;
    }
    if (String(current.owner.pid) === process.env[OWNER] && current.owner.nonce === process.env[NONCE]) return false;
    const updating = record?.owner?.pid === current.owner.pid && record.owner.nonce === current.owner.nonce;
    if (updating) {
      waitedForUpdate = true;
      update ??= new WaitBudget(120_000, CLOSURE_POLL_MS);
      if (!announced) { console.error("waiting for a Cotal update to finish"); announced = true; }
      // The restoring writer may be waiting for this caller's Manager lifecycle to drain.
      // Refuse before the Manager's ten-second fence expires, without borrowing the writer's lock.
      if (record?.phase === "restoring") {
        restore ??= new WaitBudget(2_000, CLOSURE_POLL_MS);
        if (restore.remaining() <= 0) throw new Error("an update is in progress, retry in a minute");
      } else restore = undefined;
    } else if (!announcedWriter && overall.waited() >= 1_000) {
      console.error(`waiting for another cotal command (pid ${current.owner.pid}) to finish changing this installation`);
      announcedWriter = true;
    }
    if ((updating ? update! : overall).remaining() <= 0) throw new Error(updating ? "Cotal update did not finish within 120 seconds; retry once it finishes" : `closure writer pid ${current.owner.pid} did not finish within 300 seconds`);
    yield* pause();
  }
}

/** The other process that is changing this installation now, for a read that reports it and does
 *  not wait behind it. Undefined when nobody is, or when this process's own transaction is. */
export function installationWriter(): { pid: number } | undefined {
  const current = inspectLock(lockPath());
  if (current.state !== "active") return undefined;
  if (held || (String(current.owner.pid) === process.env[OWNER] && current.owner.nonce === process.env[NONCE])) return undefined;
  return { pid: current.owner.pid };
}

/** Reserve the outer closure barrier before taking seed or extension writer locks. */
export function claimUpdateClosureAccess(recover = false): () => void {
  return claimClosure(recover);
}

/** Take the closure within `waitMs`, or return undefined while another process still holds it. A caller that
 *  already holds or borrows it gets that hold. */
export function tryClaimUpdateClosure(waitMs: number): (() => void) | undefined {
  if (held || process.env[OWNER] !== undefined || process.env[NONCE] !== undefined) return claimClosure(true);
  const timedOut = new Error();
  const start = ownerStart(process.pid) ?? "";
  let lock: HeldLock;
  try { lock = acquireLock(lockPath(), { ...CLOSURE_LOCK_OPTIONS, waitMs, onTimeout: () => timedOut }); }
  catch (error) { if (error === timedOut) return undefined; throw error; }
  ownClosure(lock, start);
  return referenceClosure();
}

/** Async barrier for extension materialization and Manager seat reservations. */
export async function claimUpdateClosureAccessAsync(localLaunch = false): Promise<() => void> {
  const path = lockPath();
  const retry = new Error();
  const wait = closureWait(localLaunch ? () => true : undefined, () => {
    const start = ownerStart(process.pid) ?? "";
    // Publish the in-process owner in the same turn as taking the file lock, so another
    // caller in this process can share it instead of waiting on its own PID.
    let lock: HeldLock;
    try {
      lock = acquireLock(path, { ...CLOSURE_LOCK_OPTIONS, waitMs: 0, onTimeout: () => retry });
    } catch (error) {
      if (error !== retry) throw error;
      return false;
    }
    try { assertClosedInstallation(localLaunch); }
    catch (error) { lock.release(); throw error; }
    ownClosure(lock, start, localLaunch);
    return true;
  });
  for (;;) {
    const borrowed = borrowClosure();
    if (borrowed) return borrowed;
    if (held) return shareClosure(localLaunch);
    const step = wait.next();
    if (step.done) return referenceClosure();
    await sleep(step.value);
  }
}

/** Run `fn` marked with this process's current hold. A claim made in an async descendant of `fn`,
 *  while the same lock is still held, shares the hold under the policy it was taken with. That
 *  includes a callback `fn` scheduled that runs after `fn` returned. Any other claim decides its own. */
export function runInClosureHold<T>(fn: () => T): T {
  return held ? operation.run(held, fn) : fn();
}

/** Share this process's hold. When a local launch took it, a strict claim that is not an async
 *  descendant of {@link runInClosureHold} for this same lock checks the installation itself, so it
 *  refuses a foreign record the launch passed. */
function shareClosure(localLaunch: boolean): () => void {
  if (heldForLaunch && !localLaunch && operation.getStore() !== held) assertClosedInstallation(false);
  return referenceClosure();
}

/** A seat reservation writes only its own selected connector set, under the ordinary barrier. */
export function claimLocalLaunchClosure(): () => void {
  return claimClosure(false, true);
}

function borrowClosure(): (() => void) | undefined {
  const owner = process.env[OWNER];
  const nonce = process.env[NONCE];
  if (!held && (owner !== undefined || nonce !== undefined)) {
    const record = readUpdateRecovery();
    if (!record && process.env.COTAL_UPDATE_CLOSURE_TRANSACTION === "1") {
      delete process.env[OWNER]; delete process.env[NONCE]; delete process.env[START]; delete process.env.COTAL_UPDATE_CLOSURE_TRANSACTION;
      return undefined;
    }
    const current = inspectLock(lockPath());
    const matchesStart = process.platform === "win32" && process.env[START] === "" && record
      ? liveWindowsUpdateClosureOwner(record, lockPath())
      : (process.platform === "win32" ? ownerStart(Number(owner)) ?? "" : current.state === "active" ? current.owner.start ?? "" : "") === (process.env[START] ?? "");
    if (current.state !== "active" || String(current.owner.pid) !== owner || current.owner.nonce !== nonce || !matchesStart)
      throw new Error("the update closure transaction owner is no longer active");
    if (record?.owner && (record.owner.nonce !== nonce || String(record.owner.pid) !== owner || record.owner.start !== (process.env[START] ?? ""))) throw new Error("the update closure capability does not match its recovery journal");
    return () => {};
  }
}

function claimClosure(recover: boolean, localLaunch = false): () => void {
  const inherited = process.env[OWNER] !== undefined || process.env[NONCE] !== undefined;
  const borrowed = borrowClosure();
  if (borrowed) return borrowed;
  if (!held) {
    if (!recover || inherited) waitForClosure(localLaunch ? () => true : undefined);
    const start = ownerStart(process.pid) ?? "";
    const lock = acquireLock(lockPath(), CLOSURE_LOCK_OPTIONS);
    if (localLaunch) {
      try {
        assertClosedInstallation(localLaunch);
      } catch (error) { lock.release(); throw error; }
    }
    ownClosure(lock, start, localLaunch);
    return referenceClosure();
  }
  return shareClosure(localLaunch);
}

function assertClosedInstallation(localLaunch: boolean): void {
  const record = readUpdateRecovery();
  if (record && record.phase !== "verified-ready" && (!localLaunch || !abandonedForeignUpdate(record))) throw interruptedUpdate();
}

function ownClosure(lock: HeldLock, start: string, localLaunch = false): void {
  held = lock;
  heldForLaunch = localLaunch;
  process.env[OWNER] = String(process.pid);
  process.env[NONCE] = lock.nonce;
  process.env[START] = start;
}

function referenceClosure(): () => void {
  references++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--references === 0) {
      held!.release(); held = undefined; heldForLaunch = false;
      delete process.env[OWNER]; delete process.env[NONCE]; delete process.env[START]; delete process.env.COTAL_UPDATE_CLOSURE_TRANSACTION;
    }
  };
}

/** Identity persisted in the existing recovery record before replacement. */
export function updateClosureOwner(): { pid: number; start: string; nonce: string } {
  if (!held) throw new Error("this process does not own the update closure transaction");
  process.env.COTAL_UPDATE_CLOSURE_TRANSACTION = "1";
  return { pid: process.pid, start: ownerStart(process.pid) ?? "", nonce: held.nonce };
}

/** The nonce of the closure this process holds itself, or undefined when it holds none. */
export function heldUpdateClosureNonce(): string | undefined {
  return held?.nonce;
}

/** Whether the recorded updater still owns this exact live closure, including its nonce. */
export function liveUpdateClosureOwner(record: UpdateRecovery, lookup = processStartToken): boolean {
  if (process.platform === "win32") return liveWindowsUpdateClosureOwner(record, lockPath());
  const owner = record.owner;
  if (!owner?.start || !owner.nonce) return false;
  try {
    const current = inspectLock(lockPath());
    return current.state === "active" && current.owner.pid === owner.pid && current.owner.start === owner.start
      && current.owner.nonce === owner.nonce && lookup(owner.pid) === owner.start;
  } catch { return false; }
}

/** No generation may activate before reconciliation or restoration is verified. */
export function updateActivationBlocked(): boolean {
  const record = readUpdateRecovery();
  // A paused retained decision is an installed target whose service runs: it activates as usual.
  return linuxUpdateActivationFenced(record) || record !== undefined && record.phase !== "verified-ready" && record.retainedPending === undefined;
}

export function linuxUpdateActivationFenced(record = readUpdateRecovery()): boolean {
  if (process.platform !== "linux") return false;
  if (lstatSync(join(homeCotalDir(), "update-linux.json"), { throwIfNoEntry: false })) return true;
  if (!record) return false;
  try {
    const attempt = JSON.parse(readFileSync(join(homeCotalDir(), "update-attempt.json"), "utf8"));
    return attempt.linuxInterrupted === true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function activationPath(installation: string): string {
  return join(homeCotalDir(), `update-activation-${createHash("sha256").update(installation).digest("hex")}.json`);
}

/** A completed software update may retain its daemon without leaving paused recovery. */
export function deferredUpdateActivation(installation: string, target: string): string | undefined {
  let record: { v?: number; installation?: string; target?: string; reason?: string };
  try { record = JSON.parse(readFileSync(activationPath(installation), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (record.v !== 1 || record.installation !== installation || typeof record.target !== "string" || typeof record.reason !== "string" || !record.reason) throw new Error("invalid deferred update activation record");
  return record.target === target ? record.reason : undefined;
}

/** Replace activation authority only while holding this update's live parent capability. */
export function recordUpdateActivation(installation: string, target: string, reason?: string): void {
  const release = claimUpdateClosureAccess();
  try {
    if (reason) writeSecretFileAtomic(activationPath(installation), `${JSON.stringify({ v: 1, installation, target, reason })}\n`);
    else rmSync(activationPath(installation), { force: true });
  } finally { release(); }
}

/** Delegate only the outer barrier, leaving each child responsible for native writer ownership. */
export function updateClosureChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!held) throw new Error("this process does not own the update closure transaction");
  return { ...env, [OWNER]: String(process.pid), [NONCE]: held.nonce, [START]: ownerStart(process.pid) ?? "" };
}
