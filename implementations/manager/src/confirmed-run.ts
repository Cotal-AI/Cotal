import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { principalKey, realDirNoSymlink } from "@cotal-ai/core";
import { flushEndingDirectory, updateRunEnding } from "@cotal-ai/seat";
import { assertRecordIdentity, defaultStartToken, seatRecordPath } from "@cotal-ai/workspace";
import { readOwnedPrivateFileBytes } from "./owned-private-file.js";
import { parseSeatRecordText, type AsleepSeatRecord } from "./resume.js";
import { launchEvidence } from "./runtime/stopped-processes.js";
import { matchingSeatEnding, seatEndingOf } from "./seat-ending.js";
import type { ManagedAgent } from "./seat-types.js";

/** Confirm the saved revision itself, including the directory entries that make it reachable after a restart. */
function durableSeatBytes(root: string, space: string, name: string): Buffer {
  const segments = [".cotal", "seat-records", space];
  if (!realDirNoSymlink(root, ...segments)) throw new Error("missing seat record directory");
  const path = seatRecordPath(root, space, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("the seat record is not a private file");
    const bytes = readFileSync(fd);
    fsyncSync(fd);
    let dir = dirname(path);
    for (let depth = segments.length; depth >= 0; depth--, dir = dirname(dir)) flushEndingDirectory(dir);
    const current = lstatSync(path), observed = readOwnedPrivateFileBytes(path);
    if (stat.dev !== current.dev || stat.ino !== current.ino || !observed || !bytes.equals(observed))
      throw new Error("the seat record changed before confirmation");
    return bytes;
  } finally { closeSync(fd); }
}

/** Retirement may leave a held record. Confirm absence under the seat lock without deleting any successor. */
export function confirmedSeatRemoval(root: string, record: AsleepSeatRecord): boolean {
  const { space, name, identity } = record.agent;
  try {
    const dir = realDirNoSymlink(root, ".cotal", "seat-records", space);
    if (!dir) return false;
    const path = seatRecordPath(root, space, name);
    flushEndingDirectory(dir);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return true;
    const saved = parseSeatRecordText(path, space, name, durableSeatBytes(root, space, name).toString("utf8"));
    return saved.agent.identity.lifecycleUid !== identity.lifecycleUid;
  } catch { return false; }
}

/** The kept record may stand in for a busy ending only after the requested stop itself survives readback. */
export function confirmedKeptStop(root: string, record: AsleepSeatRecord): boolean {
  if (record.state !== "asleep" || record.stopped?.reason !== "requested") return false;
  const { space, name } = record.agent;
  try {
    const bytes = durableSeatBytes(root, space, name);
    const saved = parseSeatRecordText(seatRecordPath(root, space, name), space, name, bytes.toString("utf8"));
    return isDeepStrictEqual(saved, JSON.parse(JSON.stringify(record)));
  } catch { return false; }
}

/** The authenticated session reply belongs to the handle that was queried, not to the next occupant of its name. */
export type SessionObservation = { sessionId: string; execution: ReturnType<typeof launchEvidence> };

export function confirmReadyRun(root: string, space: string, instanceId: string, agent: ManagedAgent, proof: SessionObservation): void {
  const { handle, name, lifecycleUid } = agent;
  const target = seatEndingOf(handle);
  const { launchProcess: occurrence, launchWorkReference: work, launchHost, launchBoot } = proof.execution;
  if (!target || !occurrence || !work || !launchHost || !launchBoot || !proof.sessionId || agent.terminalizing) return;
  const match = matchingSeatEnding(root, space, name, instanceId, lifecycleUid);
  if (match?.target.runId !== target.runId || match.target.path !== target.path) return;
  updateRunEnding(target, row => {
    if (!isDeepStrictEqual(row, match.row) || row.once || row.state !== "running" || row.recovery || row.confirmed ||
        row.boot !== launchBoot || row.host !== launchHost || row.manager?.pid !== process.pid ||
        row.manager.start !== defaultStartToken(process.pid)) return row;
    const bytes = durableSeatBytes(root, space, name);
    const liveDigest = createHash("sha256").update(bytes).digest("hex");
    if (liveDigest !== row.recordDigest) return row;
    const live = parseSeatRecordText(seatRecordPath(root, space, name), space, name, bytes.toString("utf8"));
    const { identity, launch } = live.agent;
    if (live.version !== "cotal-seat-record/v2" || live.state !== "live" || live.instanceId !== instanceId ||
        identity.mode === "open" || identity.lifecycleUid !== lifecycleUid || launch.sessionId !== proof.sessionId ||
        launch.connector !== agent.agent || launch.runtime !== handle.kind ||
        (identity.mode === "user" ? identity.owner !== agent.userOwner || principalKey(identity.owner, identity.actor).key !== agent.id
          : agent.userOwner !== undefined || identity.id !== agent.id) ||
        live.launchBoot !== launchBoot || live.launchHost !== launchHost || !isDeepStrictEqual(live.launchProcess, occurrence) ||
        !isDeepStrictEqual(live.launchWorkReference, work) || !isDeepStrictEqual(launchEvidence(handle), proof.execution) ||
        handle.status() !== "running" || assertRecordIdentity({ pid: occurrence.pid, token: occurrence.start }).kind !== "match") return row;
    return { ...row, confirmed: { version: 1, liveDigest } };
  });
}
