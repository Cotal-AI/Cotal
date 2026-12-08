import { heldSeatRecordRemedies, oneLine, readLocalRecordSource, recordOperationWarning, seatRecordPath, type LocalProcessContext } from "@cotal-ai/workspace";

type SeatCoordinate = { name: string; lifecycleUid?: string };

/** Only check records for the exact manager's stop scope, after that manager returned and exited. */
export function reportKeptStopSeatRecords(target: LocalProcessContext, seats: readonly SeatCoordinate[]): void {
  for (const { name, lifecycleUid } of seats) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(name) || !lifecycleUid || !/^[A-Za-z0-9_-]{1,128}$/.test(target.space)) continue;
    const path = seatRecordPath(target.root, target.space, name);
    try {
      const bytes = readLocalRecordSource(path, 512 * 1024, true);
      if (bytes === undefined) continue;
      const record = JSON.parse(bytes.toString("utf8"));
      if (record?.version === undefined || record.version === "cotal-seat-record/v1") continue;
    } catch { continue; }
    recordOperationWarning({ code: "SEAT_RECORD_KEPT", target: { root: target.root, space: target.space, name, path }, message: `The seat record for ${oneLine(name)} was kept at ${oneLine(path)}. ${heldSeatRecordRemedies}` });
  }
}

/** A successful batch can contain held entries. The control reply already carries the rows. */
export function reportHeldResumeEntries(target: LocalProcessContext, data: unknown): void {
  const agents = (data as { agents?: unknown } | undefined)?.agents;
  if (!Array.isArray(agents)) return;
  for (const row of agents) {
    const name = row?.name;
    if (typeof name !== "string" || row?.reply?.ok !== false || typeof row.reply.error !== "string" || !row.reply.error.startsWith("seat record ")) continue;
    recordOperationWarning({ code: "SEAT_RECORD_KEPT", target: { root: target.root, space: target.space, name }, message: `The seat record for ${oneLine(name)} was kept and the agent was not started. ${heldSeatRecordRemedies}` });
  }
}
