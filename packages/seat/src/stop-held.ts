import { connect, type Socket } from "node:net";
import { FrameReader, GRACE_MS, encodeFrame, unsupportedTransport } from "./protocol.js";
import { isSeatId, readRecord, recordPath, type SeatRecord } from "./record.js";
import { identityVerdict } from "./reap.js";

/** What ending one held seat did. `not-held` is the one answer for an id that is unknown, not held, or
 *  not this user's, so the answer says nothing about which. `unconfirmed`: the custodian accepted the stop
 *  but the child was not seen gone in time. */
export type StopHeldOutcome =
  | { state: "ended"; instanceId: string }
  | { state: "not-held" }
  | { state: "unconfirmed"; instanceId: string; reason: string };

const REPLY_MS = 2_000;

/** Send one request on `sock` and wait at most REPLY_MS for its answer. */
async function ask(sock: Socket, frames: Record<string, unknown>[], id: number, body: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  sock.write(encodeFrame({ id, ...body }));
  const deadline = Date.now() + REPLY_MS;
  while (Date.now() < deadline) {
    const reply = frames.find((frame) => frame.id === id);
    if (reply) return reply;
    await new Promise((r) => setTimeout(r, 25));
  }
  return undefined;
}

/**
 * End one held seat by its custody id, for a person: read the seat's own record, say hello with its
 * token and assignment without claiming, send stop-held, and wait for the child's recorded start identity
 * to be gone. The custodian admits stop-held only while it holds the seat, so this never ends a seat a
 * Manager holds. Nothing is retried and nothing is signalled from here.
 */
export async function stopHeldSeat(root: string, id: string): Promise<StopHeldOutcome> {
  if (process.platform !== "linux") throw unsupportedTransport();
  let rec: SeatRecord;
  try {
    if (!isSeatId(id)) return { state: "not-held" };
    rec = readRecord(recordPath(root, id));
  } catch {
    return { state: "not-held" };
  }
  if (rec.space === undefined || rec.managerInstanceId === undefined) return { state: "not-held" };
  let sock: Socket;
  try {
    sock = await new Promise<Socket>((resolve, reject) => {
      const s = connect(rec.socket);
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });
  } catch {
    return { state: "not-held" };
  }
  const frames: Record<string, unknown>[] = [];
  const reader = new FrameReader();
  sock.on("data", (chunk) => { try { frames.push(...(reader.push(chunk) as Record<string, unknown>[])); } catch { sock.destroy(); } });
  sock.on("error", () => {});
  try {
    const hello = await ask(sock, frames, 1, { op: "hello", token: rec.token, seat: rec.id, space: rec.space, managerInstanceId: rec.managerInstanceId });
    if (hello?.ok !== true) return { state: "not-held" };
    const stop = await ask(sock, frames, 2, { op: "stop-held" });
    if (stop?.ok !== true) return { state: "not-held" };
  } finally {
    sock.destroy();
  }
  const instanceId = rec.managerInstanceId;
  if (rec.childStart === undefined) return { state: "unconfirmed", instanceId, reason: "the record carries no child start identity" };
  const deadline = Date.now() + GRACE_MS + REPLY_MS;
  while (Date.now() < deadline) {
    if (identityVerdict(rec.childPid, rec.childStart) === "gone") return { state: "ended", instanceId };
    await new Promise((r) => setTimeout(r, 50));
  }
  return { state: "unconfirmed", instanceId, reason: "its process was still running after the stop was accepted" };
}
