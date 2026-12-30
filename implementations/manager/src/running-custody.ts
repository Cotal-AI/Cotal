import { bootToken, processStatFields, readRecordedSeatExit, socketPath, type SeatRecord as CustodyRecord } from "@cotal-ai/seat";
import type { SeatRecord } from "./resume.js";
import { custodyRoot } from "./runtime/custodial-pty.js";
import { processHost } from "./runtime/stopped-processes.js";

function stillRunning(pid: number, start: string | undefined): boolean {
  if (start === undefined) return false;
  const stat = processStatFields(pid);
  return stat?.[19] === start && stat[0] !== "Z" && stat[0] !== "X";
}

/** A missing release pointer is never filled in from a name alone. An existing live launch record
 * and one custody record must describe the same process occurrence on this boot. The custodian's
 * controller fence separately proves that the previous controller has gone or released. */
export function runningCustody(record: SeatRecord, candidates: readonly CustodyRecord[]): CustodyRecord | undefined {
  if (process.platform !== "linux" || record.state !== "live" || record.agent.identity.mode !== "user" ||
      record.agent.launch.runtime !== "pty" || !record.launchProcess || !record.launchBoot || !record.launchHost) return;
  const boot = bootToken();
  if (!boot || boot !== record.launchBoot || record.launchHost !== processHost()) return;
  const { pid, start } = record.launchProcess;
  const root = custodyRoot();
  const matches = candidates.filter((seat) => seat.space === record.agent.space && seat.managerInstanceId === record.instanceId &&
    seat.name === record.agent.name && seat.lifecycleUid === record.agent.identity.lifecycleUid &&
    seat.bootId === boot && seat.childPid === pid && seat.childStart === start &&
    seat.custodianPid !== pid && seat.socket === socketPath(root, seat.id) &&
    stillRunning(seat.custodianPid, seat.custodianStart) && stillRunning(pid, start) && !readRecordedSeatExit(root, seat.id));
  if (matches.length === 1) return matches[0];
}
