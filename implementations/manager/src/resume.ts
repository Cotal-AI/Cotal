import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import {
  heldSeatRecordRemedies, parseResumeControlArgs as parseResumeDocument, resumeAgentSchema as agent, resumeAgentUidSchema as agentUid,
  resumeDigestSchema as digest, resumeLabelSchema as label, seatRecordPath,
} from "@cotal-ai/workspace";
import { z } from "zod";
import type { ManagerResumeAgent, ManagerResumeInventory } from "./manager.js";
import { clearSupersededHostRestartDrop } from "./host-restart-drops.js";
import { readOwnedPrivateFile } from "./owned-private-file.js";
import { bindSeatEnding, matchingSeatEnding } from "./seat-ending.js";
import { createHash } from "node:crypto";

export { MAX_RESUME_COMMIT_BYTES, MAX_RESUME_CONTROL_BYTES, parseResumeCommitArgs, parseResumeFinalizeArgs } from "@cotal-ai/workspace";
export { readOwnedPrivateFile, readOwnedPrivateFileBytes } from "./owned-private-file.js";

export interface ResumeControlArgs {
  attemptId: string;
  inventory: ManagerResumeInventory;
}

/** Strict, bounded wire parser, read as the Manager's own interfaces. Unknown fields are rejected so secrets cannot hitchhike in inventory. */
export function parseResumeControlArgs(value: unknown): ResumeControlArgs {
  return parseResumeDocument(value) as ResumeControlArgs;
}

/** A spawn's `supervise` restart budget. Admission and the seat record read this one rule, so a
 *  policy the record would refuse is never admitted and launched first. */
export const supervisePolicy = z.strictObject({ restarts: z.number().int().min(1), windowMs: z.number().int().min(1) });

/** What a successor manager needs to take back one seat this manager runs, should this manager's
 *  process end without stopping it: the seat's resume entry, and for a supervised seat the restart
 *  policy its spawn carried and the deaths already counted against it (#4094). One file per seat,
 *  written by the manager that runs it. The entry carries file references and digests only, never a
 *  secret value. */
const seatRecordV1 = z.strictObject({
  version: z.literal("cotal-seat-record/v1"),
  instanceId: z.string().min(1).max(256),
  supervise: supervisePolicy.optional(),
  crashes: z.array(z.number().int().nonnegative()).max(1024),
  agent,
});

const keeperEntry = z.strictObject({
  credentialId: z.string().min(1).max(256),
  holderPrincipal: z.string().min(1).max(256),
  exp: z.number().int().positive(),
});

const seatSleep = z.strictObject({
  at: z.number(),
  sessionId: z.string(),
  reopen: z.boolean(),
  sessionDigest: digest.optional(),
  // Only in this computer's seat record. Null means the file-based seat did not provide a path.
  sessionFile: z.string().min(1).max(16 * 1024).nullable().optional(),
  // The conversation had no turn, so its harness saved nothing and the wake begins another one.
  unused: z.literal(true).optional(),
  wakeBy: z.number().optional(),
  keptUntil: z.number().optional(),
  reason: z.string().optional(),
  keepers: z.array(keeperEntry).max(64).optional(),
}).refine((sleep) => sleep.reopen || sleep.sessionDigest === undefined, {
  path: ["sessionDigest"], message: "requires reopen to be true",
}).refine((sleep) => sleep.keptUntil === undefined || (sleep.wakeBy !== undefined && sleep.wakeBy <= sleep.keptUntil), {
  path: ["wakeBy"], message: "required with keptUntil and must not be later than it",
});
const stoppedSeat = z.strictObject({
  at: z.number().int().nonnegative(),
  reason: z.enum(["exited", "killed", "out-of-memory", "host-restarted", "requested"]),
  exitCode: z.number().int().optional(),
  signal: z.number().int().positive().optional(),
});
const workReference = z.strictObject({ kind: label, id: z.string().regex(/^work-[a-f0-9]{32}$/) });
const launchProcess = z.strictObject({ pid: z.number().int().positive(), start: z.string().regex(/^\d+$/) });
const stoppedExecution = z.strictObject({
  boot: z.string().min(1).optional(),
  host: digest.optional(),
  group: z.number().int().min(2).optional(),
  process: launchProcess.optional(),
  workReference: workReference.optional(),
  workExitProved: z.literal(true).optional(),
  unconfirmed: z.literal(true).optional(),
});
const seatRecordV2 = seatRecordV1.extend({
  version: z.literal("cotal-seat-record/v2"),
  state: z.enum(["live", "asleep", "waking", "ended"]),
  agentUid,
  lastStoppedAt: z.number().int().nonnegative().optional(),
  launchBoot: z.string().min(1).max(128).optional(),
  launchHost: digest.optional(),
  launchProcess: launchProcess.optional(),
  launchWorkReference: workReference.optional(),
  sleep: seatSleep.optional(),
  stopped: stoppedSeat.optional(),
  priorProcesses: stoppedExecution.optional(),
  replacementProcesses: z.array(stoppedExecution).optional(),
  wakeBoot: z.string().min(1).max(128).optional(),
  wakeHost: digest.optional(),
  wakeProcess: launchProcess.extend({ boot: z.string().min(1), host: digest.optional(), group: z.number().int().min(2).optional(), workReference: workReference.optional() }).partial({ pid: true, start: true, boot: true })
    .refine((process) => (process.pid === undefined) === (process.start === undefined)).optional(),
}).refine((record) => (record.state === "asleep" || record.state === "waking") === (record.sleep !== undefined), {
  path: ["sleep"], message: "required on an asleep or waking seat and forbidden otherwise",
}).refine((record) => (record.wakeProcess === undefined && record.wakeBoot === undefined && record.wakeHost === undefined) || record.state === "waking", {
  path: ["wakeProcess"], message: "allowed only during wake",
}).refine((record) => record.stopped === undefined || (record.sleep?.reopen === true &&
  record.sleep.at === record.stopped.at && record.sleep.sessionId.length > 0 && record.agent.launch.sessionId === record.sleep.sessionId), {
  path: ["stopped"], message: "requires one exact retained session and stop time",
}).refine((record) => (record.priorProcesses === undefined && record.replacementProcesses === undefined) || record.stopped !== undefined, {
  path: ["priorProcesses"], message: "requires a stopped process record",
}).refine((record) => (record.launchBoot === undefined && record.launchProcess === undefined && record.launchWorkReference === undefined) || record.state === "live", {
  path: ["launchBoot"], message: "requires a live launch record",
}).refine((record) => record.launchHost === undefined || record.state === "live" || record.state === "ended", {
  path: ["launchHost"], message: "requires a live or ended launch record",
}).refine((record) => record.agent.identity.mode !== "static" || record.sleep?.wakeBy === record.sleep?.keptUntil, {
  path: ["sleep", "wakeBy"], message: "must equal keptUntil for a static-auth seat",
});

export type PersistedKeeperEntry = z.infer<typeof keeperEntry>;
export type SeatSleepRecord = z.infer<typeof seatSleep>;
export type StoppedSeat = z.infer<typeof stoppedSeat>;
export type StoppedExecution = z.infer<typeof stoppedExecution>;
type SeatRecordV1 = Omit<z.infer<typeof seatRecordV1>, "agent"> & { agent: ManagerResumeAgent };
export type SeatRecordV2 = Omit<z.infer<typeof seatRecordV2>, "agent"> & { agent: ManagerResumeAgent };
type LaunchEvidence = Pick<SeatRecordV2, "launchBoot" | "launchHost" | "launchProcess" | "launchWorkReference">;
type LiveSeatRecord = SeatRecordV1 & LaunchEvidence & Pick<SeatRecordV2, "lastStoppedAt" | "agentUid">;
export type AsleepSeatRecord = Omit<SeatRecordV2, "state" | "sleep"> & { state: "asleep" | "waking"; sleep: SeatSleepRecord };
export type SeatRecord = (SeatRecordV1 & { state: "live"; agentUid?: undefined; lastStoppedAt?: undefined } & {
  [K in keyof LaunchEvidence]?: undefined;
}) | SeatRecordV2;

export class HeldSeatRecordError extends Error {
  constructor(path: string, reason: string) {
    super(`seat record ${path} is held: ${reason}`);
  }
}

const heldDiagnostics = new WeakMap<object, Set<string>>();

export function heldSeatDiagnosticReported(manager: object, message: string): boolean {
  return heldDiagnostics.get(manager)?.has(message) ?? false;
}

export function reportHeldSeatRecord(manager: object, error: HeldSeatRecordError): void {
  let seen = heldDiagnostics.get(manager);
  if (!seen) heldDiagnostics.set(manager, seen = new Set());
  if (seen.has(error.message)) return;
  seen.add(error.message);
  console.error(`! ${error.message}`);
}

function seatRecordHold(record: SeatRecord): string | undefined {
  if (record.state === "asleep") return "it describes an asleep seat";
  if (record.state === "waking") return "its wake may have left a live process";
  if (record.agentUid === undefined) return undefined;
  if (record.state !== "ended") return "its agent ID cannot be verified";
  return "its ended agent ID cannot be verified for compaction. The record was kept and nothing was deleted. " +
    heldSeatRecordRemedies;
}

export function sameSeatIdentity(left: SeatRecord["agent"]["identity"], right: SeatRecord["agent"]["identity"]): boolean {
  if (left.lifecycleUid !== right.lifecycleUid || left.mode !== right.mode) return false;
  return left.mode === "user"
    ? right.mode === "user" && left.owner === right.owner && left.actor === right.actor
    : right.mode !== "user" && left.id === right.id;
}

export { seatRecordPath };

/** Values can change at refresh; every object member must remain representable at the same path.
 * Arrays can grow or shrink, such as crash history. Check the shape of retained elements. */
function keepsSeatRecordMembers(before: unknown, after: unknown): boolean {
  if (Array.isArray(before)) return Array.isArray(after) &&
    before.slice(0, after.length).every((value, index) => keepsSeatRecordMembers(value, after[index]));
  if (!before || typeof before !== "object") return true;
  return !!after && typeof after === "object" && !Array.isArray(after) &&
    Object.entries(before).every(([key, value]) => Object.hasOwn(after, key) &&
      keepsSeatRecordMembers(value, (after as Record<string, unknown>)[key]));
}

function v1LiveFields(record: SeatRecord): unknown {
  const { state: _state, ...retained } = record;
  return { ...retained, version: "cotal-seat-record/v1" };
}

/** A terminal operation may remove only the live record of this unlinked lifecycle. */
function seatRecordCanRemove(record: SeatRecord, lifecycleUid: string): boolean {
  if (record.state !== "live" || record.agentUid !== undefined || record.agent.identity.lifecycleUid !== lifecycleUid) return false;
  if (record.version === "cotal-seat-record/v1") return true;
  const { launchBoot: _boot, launchHost: _host, launchProcess: _process, launchWorkReference: _work, lastStoppedAt: _at, ...live } = record;
  const fields = v1LiveFields(live);
  const v1 = seatRecordV1.safeParse(fields);
  return v1.success && keepsSeatRecordMembers(fields, JSON.parse(JSON.stringify(v1.data)));
}

/** Replace the record atomically, so a crash mid-write leaves the previous one. */
export function writeSeatRecord(root: string, record: LiveSeatRecord): void {
  const path = seatRecordPath(root, record.agent.space, record.agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, record.agent.space, record.agent.name);
  if (current?.version === "cotal-seat-record/v2") {
    const reason = seatRecordHold(current);
    if (reason) throw new HeldSeatRecordError(path, reason);
    checkEndedRelease(root, path, current);
    if (current.state === "live" &&
        (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity)))
      throw new HeldSeatRecordError(path, "it describes a different live lifecycle");
  }
  // A version 1 record is always live. A released seat's record is the next Manager's only way back
  // to it, and a spawn may take the name while that seat is still held, so its record is not replaced.
  if (current?.version === "cotal-seat-record/v1" && !sameSeatIdentity(current.agent.identity, record.agent.identity))
    throw new HeldSeatRecordError(path, "it describes a different live lifecycle");
  // An ended record belongs to an earlier lifecycle of the name, so nothing of it is carried over.
  const refreshed = current?.version === "cotal-seat-record/v2" && current.state === "live" ? current : undefined;
  if (hasV2LiveFields(record) || (refreshed && hasV2LiveFields(refreshed))) {
    writeLiveSeatV2(path, record, refreshed);
    clearRestartDropForRecord(root, record);
    return;
  }
  const { agentUid: _uid, launchBoot: _boot, launchHost: _host, launchProcess: _process, launchWorkReference: _work, lastStoppedAt: _at, ...v1 } = record;
  const next = seatRecordV1.safeParse(v1);
  if (!next.success) {
    if (refreshed)
      throw new HeldSeatRecordError(path, "a version 1 refresh would drop a retained field");
    throw next.error;
  }
  const bytes = `${JSON.stringify(next.data)}\n`;
  if (refreshed && !keepsSeatRecordMembers(v1LiveFields(refreshed), JSON.parse(bytes)))
    throw new HeldSeatRecordError(path, "a version 1 refresh would drop a retained field");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, bytes);
  clearRestartDropForRecord(root, record);
}

function clearRestartDropForRecord(root: string, record: LiveSeatRecord | SeatRecordV2): void {
  const { space, name, identity } = record.agent;
  if (identity.mode === "user") clearSupersededHostRestartDrop(root, space, record.instanceId, name, identity.lifecycleUid);
}

function hasV2LiveFields(record: LaunchEvidence & { lastStoppedAt?: number; agentUid?: string }): boolean {
  return record.launchBoot !== undefined || record.launchHost !== undefined || record.launchProcess !== undefined ||
    record.launchWorkReference !== undefined || record.lastStoppedAt !== undefined || record.agentUid !== undefined;
}

function writeLiveSeatV2(path: string, record: LiveSeatRecord, current?: SeatRecordV2): void {
  const previous = current?.state === "live" && record.launchBoot === undefined ? current : undefined;
  const value = seatRecordV2.parse({
    ...record, version: "cotal-seat-record/v2", state: "live",
    agentUid: record.agentUid ?? current?.agentUid,
    lastStoppedAt: record.lastStoppedAt ?? current?.lastStoppedAt ?? current?.stopped?.at,
    launchBoot: record.launchBoot ?? previous?.launchBoot,
    launchHost: record.launchHost ?? previous?.launchHost,
    launchProcess: record.launchProcess ?? previous?.launchProcess,
    launchWorkReference: record.launchWorkReference ?? previous?.launchWorkReference,
  });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(value)}\n`);
}

/** Undefined when no record exists. An unreadable v1 record is damage; a suspect newer record is held. */
export function readSeatRecord(root: string, space: string, name: string): SeatRecord | undefined {
  const path = seatRecordPath(root, space, name);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  return parseSeatRecordText(path, space, name, text);
}

export function readPrivateSeatRecord(root: string, space: string, name: string): SeatRecord | undefined {
  const path = seatRecordPath(root, space, name);
  const text = readOwnedPrivateFile(path);
  return text === undefined ? undefined : parseSeatRecordText(path, space, name, text);
}

export function parseSeatRecordText(path: string, space: string, name: string, text: string): SeatRecord {
  const value: unknown = JSON.parse(text);
  const version = value && typeof value === "object" && "version" in value ? value.version : undefined;
  if (version !== undefined && version !== "cotal-seat-record/v1") {
    if (version !== "cotal-seat-record/v2")
      throw new HeldSeatRecordError(path, "unsupported version");
    const parsed = seatRecordV2.safeParse(value);
    if (!parsed.success)
      throw new HeldSeatRecordError(path, parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; "));
    if (parsed.data.agent.space !== space || parsed.data.agent.name !== name)
      throw new HeldSeatRecordError(path, "its agent space or name does not match the path");
    return parsed.data as SeatRecord;
  }
  const parsed = seatRecordV1.safeParse(value);
  if (!parsed.success)
    throw new Error(`seat record ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  return { ...parsed.data, state: "live" } as SeatRecord;
}

/** A seat cannot start from an unsupported record or replace a sleeping or unverified linked seat. */
export function checkSeatRecordLaunch(root: string, space: string, name: string, lifecycleUid?: string): void {
  const record = readSeatRecordIgnoringDamagedV1(root, space, name);
  if (record?.version !== "cotal-seat-record/v2") return;
  const path = seatRecordPath(root, space, name);
  checkV2SeatRecordLaunch(path, record, lifecycleUid);
  checkEndedRelease(root, path, record);
}

export function checkV2SeatRecordLaunch(path: string, record: SeatRecord, lifecycleUid?: string): void {
  const exact = record.agent.identity.lifecycleUid === lifecycleUid;
  const reason = seatRecordHold(record) ?? (record.state === "ended"
    ? exact ? "it describes an ended lifecycle" : undefined
    : exact ? undefined : "it describes a different live lifecycle");
  if (reason) throw new HeldSeatRecordError(path, reason);
}

function readSeatRecordIgnoringDamagedV1(root: string, space: string, name: string): SeatRecord | undefined {
  try {
    return readSeatRecord(root, space, name);
  } catch (error) {
    if (error instanceof HeldSeatRecordError) throw error;
    return undefined;
  }
}

/** Remove the record of one incarnation. A record of another incarnation under the same name is left. */
export function removeSeatRecord(root: string, space: string, name: string, lifecycleUid: string): void {
  const path = seatRecordPath(root, space, name);
  const current = readSeatRecordIgnoringDamagedV1(root, space, name);
  if (current === undefined) {
    // An unreadable record names no incarnation, so it cannot be another one's: remove it.
    rmSync(path, { force: true });
    return;
  }
  if (seatRecordCanRemove(current, lifecycleUid)) rmSync(path, { force: true });
}

/** Record a verified end in the existing seat format so old Managers can reuse the name. */
export function writeEndedSeatRecord(root: string, instanceId: string, agent: ManagerResumeAgent): void {
  const path = seatRecordPath(root, agent.space, agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, agent.space, agent.name);
  if (current) checkEndedRelease(root, path, current);
  if (current?.agentUid !== undefined) throw new HeldSeatRecordError(path, "it belongs to a linked agent");
  if (current && current.state !== "ended" && (current.state !== "live" || current.instanceId !== instanceId || !sameSeatIdentity(current.agent.identity, agent.identity)))
    throw new HeldSeatRecordError(path, "it does not describe this live lifecycle");
  const priorHost = current?.instanceId === instanceId && sameSeatIdentity(current.agent.identity, agent.identity) ? current.launchHost : undefined;
  const released = priorHost !== undefined && readReleasedSeatReference(root, agent.space, agent.name, true)?.lifecycleUid === agent.identity.lifecycleUid;
  const record = seatRecordV2.parse({ version: "cotal-seat-record/v2", state: "ended", instanceId, agent,
    ...(released ? { launchHost: priorHost } : {}), crashes: current?.state === "live" ? current.crashes : [] });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(record)}\n`);
}

/** Only a keeper update or a credential renewal can carry the same shutdown forward.
 * Never attach an old ending to a changed conversation, placement or lifecycle. */
function refreshEnding(root: string, before: AsleepSeatRecord, next: AsleepSeatRecord) {
  if (before.state !== "asleep" || before.stopped?.reason !== "host-restarted") return;
  const expected = seatRecordV2.parse(before);
  expected.sleep!.keepers = next.sleep.keepers;
  if (expected.agent.identity.mode === "static" && next.agent.identity.mode === "static")
    expected.agent.identity.credential.sha256 = next.agent.identity.credential.sha256;
  if (JSON.stringify(expected) !== JSON.stringify(seatRecordV2.parse(next))) return;
  const { space, name, identity } = before.agent;
  const match = matchingSeatEnding(root, space, name, before.instanceId, identity.lifecycleUid);
  if (!match) return;
  const previousDigest = createHash("sha256").update(`${JSON.stringify(seatRecordV2.parse(before))}\n`).digest("hex");
  return match.row.recordDigest === previousDigest ? { target: match.target, previousDigest } : undefined;
}

/** Write or update an asleep v2 seat record atomically for the same instance and lifecycle. */
export function writeAsleepSeatRecord(root: string, record: AsleepSeatRecord, refreshFrom?: AsleepSeatRecord): void {
  const path = seatRecordPath(root, record.agent.space, record.agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, record.agent.space, record.agent.name);
  if (current?.version === "cotal-seat-record/v2") {
    checkEndedRelease(root, path, current);
    if (current.agentUid !== undefined && current.agentUid !== record.agentUid)
      throw new HeldSeatRecordError(path, "its agent ID cannot be verified");
    if (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity))
      throw new HeldSeatRecordError(path, `it describes a different ${current.state} lifecycle`);
  }
  if (current?.version === "cotal-seat-record/v1" &&
      (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity)))
    throw new HeldSeatRecordError(path, "it describes a different live lifecycle");
  const parsed = seatRecordV2.safeParse(record);
  if (!parsed.success)
    throw new Error(`asleep seat record ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const refresh = refreshFrom && refreshEnding(root, refreshFrom, record);
  const written = `${JSON.stringify(parsed.data)}\n`;
  writeSecretFileAtomic(path, written);
  if (refresh) bindSeatEnding(refresh.target, root, record.agent.space, record.agent.name, record.agent.identity.lifecycleUid,
    { previousDigest: refresh.previousDigest, written });
  clearRestartDropForRecord(root, record);
}

/** Transition an asleep seat record back to live for the exact same instance and lifecycle after keeper fencing succeeds. */
export function clearAsleepSeatRecordToLive(root: string, record: LiveSeatRecord): void {
  const path = seatRecordPath(root, record.agent.space, record.agent.name);
  const current = readSeatRecordIgnoringDamagedV1(root, record.agent.space, record.agent.name);
  if (current?.version === "cotal-seat-record/v2") {
    checkEndedRelease(root, path, current);
    if (current.instanceId !== record.instanceId || !sameSeatIdentity(current.agent.identity, record.agent.identity))
      throw new HeldSeatRecordError(path, `it describes a different ${current.state} lifecycle`);
    if (hasV2LiveFields(record) || current.agentUid !== undefined || current.lastStoppedAt !== undefined || current.stopped !== undefined)
      return writeLiveSeatV2(path, record, current);
  }
  if (hasV2LiveFields(record))
    return writeLiveSeatV2(path, record);
  const { agentUid: _uid, launchBoot: _boot, launchHost: _host, launchProcess: _process, launchWorkReference: _work, lastStoppedAt: _at, ...v1 } = record;
  const nextV1 = seatRecordV1.parse(v1);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(nextV1)}\n`);
}

/** Remove a retired asleep seat record, leaving an ended record available as a stop receipt. */
export function removeAsleepSeatRecord(root: string, space: string, name: string, instanceId: string, lifecycleUid: string): void {
  const path = seatRecordPath(root, space, name);
  const current = readSeatRecordIgnoringDamagedV1(root, space, name);
  if (!current) return;
  if (current.instanceId !== instanceId || current.agent.identity.lifecycleUid !== lifecycleUid) return;
  if (current.version === "cotal-seat-record/v2" && current.agentUid !== undefined) return;
  rmSync(path, { force: true });
}

/** The runtime reference of a seat a default stop released while it was still running. The seat
 *  record names the lifecycle. This file names the seat the next manager adopts, or retires once
 *  the runtime proves it gone. It carries no secret. */
export const releasedSeatReference = z.strictObject({
  version: z.literal("cotal-released-seat/v1"),
  lifecycleUid: z.string().min(1).max(256),
  kind: label,
  id: z.string().min(1).max(512),
});

export type ReleasedSeatReference = z.infer<typeof releasedSeatReference>;

function checkEndedRelease(root: string, path: string, record: SeatRecord): void {
  if (record.state !== "ended") return;
  const { space, name, identity } = record.agent;
  let pointer: ReleasedSeatReference | undefined;
  try { pointer = readReleasedSeatReference(root, space, name, true); }
  catch { throw new HeldSeatRecordError(path, "its released runtime reference could not be verified"); }
  if (pointer?.lifecycleUid === identity.lifecycleUid)
    throw new HeldSeatRecordError(path, "its released runtime custody is unresolved");
}

export function releasedSeatReferencePath(root: string, space: string, name: string): string {
  return join(root, ".cotal", "seat-records", space, `${name}.runtime-ref`);
}

/** The names of the seats a default stop released. Only a missing folder means there are none. */
export function releasedSeatNames(root: string, space: string): string[] {
  let files: string[];
  try {
    files = readdirSync(join(root, ".cotal", "seat-records", space));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const ending = ".runtime-ref";
  return files.filter((file) => file.endsWith(ending) && file !== ending).map((file) => file.slice(0, -ending.length)).sort();
}

export function writeReleasedSeatReference(root: string, space: string, name: string, reference: ReleasedSeatReference): void {
  const path = releasedSeatReferencePath(root, space, name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSecretFileAtomic(path, `${JSON.stringify(releasedSeatReference.parse(reference))}\n`);
}

/** Undefined when this manager released no seat under that name. A file that does not parse throws. */
export function readReleasedSeatReference(root: string, space: string, name: string, requirePrivate = false): ReleasedSeatReference | undefined {
  const path = releasedSeatReferencePath(root, space, name);
  let text: string;
  try {
    if (requirePrivate) {
      const privateText = readOwnedPrivateFile(path, true);
      if (privateText === undefined) throw new Error(`released seat ${path}: it is not an owner-private regular file`);
      text = privateText;
    } else text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const parsed = releasedSeatReference.safeParse(JSON.parse(text));
  if (!parsed.success)
    throw new Error(`released seat ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/** Remove only the pointer whose exact custody was proved. Missing or replaced pointers are left alone. */
export function removeProvedReleasedSeatReference(root: string, space: string, name: string, expected: ReleasedSeatReference): void {
  const current = readReleasedSeatReference(root, space, name, true);
  if (current?.lifecycleUid === expected.lifecycleUid && current.kind === expected.kind && current.id === expected.id)
    rmSync(releasedSeatReferencePath(root, space, name), { force: true });
}

/** Remove the reference of one incarnation. A reference of another incarnation under the same name is left. */
export function removeReleasedSeatReference(root: string, space: string, name: string, lifecycleUid: string): void {
  const path = releasedSeatReferencePath(root, space, name);
  let current: ReleasedSeatReference | undefined;
  try {
    current = readReleasedSeatReference(root, space, name);
  } catch {
    rmSync(path, { force: true });
    return;
  }
  if (current?.lifecycleUid === lifecycleUid) rmSync(path, { force: true });
}
