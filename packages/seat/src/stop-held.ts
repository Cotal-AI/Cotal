import { readdirSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { adoptSeat } from "./handle.js";
import { FrameReader, GRACE_MS, encodeFrame, unsupportedTransport } from "./protocol.js";
import { bootToken, isSeatId, readRecord, recordPath, socketPath, type SeatRecord } from "./record.js";
import { fromEarlierBoot, identityVerdict } from "./reap.js";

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

/** The seats of a Manager that is gone. */
export interface SeatsLeft {
  /** Its seats whose child still runs. */
  running: SeatRecord[];
  /** Records that can't be read and whose custodian may still be there, so nobody can say whose seat it is. */
  unread: string[];
  /** Records that can't be read and whose custodian is gone. */
  passedOver: string[];
}

const childRuns = (rec: SeatRecord): boolean => rec.childStart !== undefined && identityVerdict(rec.childPid, rec.childStart) === "live";

/** Whether something may listen at `path`. Only a refused connection and a missing socket say that nothing does. */
function mayListen(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(path);
    const timer = setTimeout(() => answer(true), REPLY_MS);
    const answer = (listens: boolean) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(listens);
    };
    sock.once("connect", () => answer(true));
    sock.once("error", (e) => answer(!["ECONNREFUSED", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")));
  });
}

/** What these Manager instances left in `space`. A seat of another space or instance is not among it. */
export async function seatsLeftBy(root: string, space: string, instances: ReadonlySet<string>): Promise<SeatsLeft> {
  const left: SeatsLeft = { running: [], unread: [], passedOver: [] };
  let ids: string[] = [];
  try {
    if (instances.size > 0) ids = readdirSync(root).filter(isSeatId);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const boot = bootToken();
  await Promise.all(ids.map(async (id) => {
    const file = recordPath(root, id);
    let rec: SeatRecord;
    try {
      rec = readRecord(file);
    } catch (e) {
      if (await mayListen(socketPath(root, id))) left.unread.push(file);
      else if ((e as NodeJS.ErrnoException).code !== "ENOENT") left.passedOver.push(file);
      return;
    }
    const own = rec.space === space && rec.managerInstanceId !== undefined && instances.has(rec.managerInstanceId);
    const earlier = boot !== undefined && rec.bootId !== undefined && fromEarlierBoot(rec, boot);
    if (own && !earlier && childRuns(rec)) left.running.push(rec);
  }));
  return left;
}

/**
 * End every seat that these Manager instances left running in `space`. The caller knows that none of them runs or starts again. A held seat
 * ends as {@link stopHeldSeat} ends it. A seat whose Manager died before it could release it is claimed and released first, as that Manager's
 * next start would, so one that another Manager holds is left alone. `running` is what still runs afterwards.
 */
export async function stopSeatsOf(root: string, space: string, instances: ReadonlySet<string>): Promise<SeatsLeft> {
  if (process.platform !== "linux") throw unsupportedTransport();
  const left = await seatsLeftBy(root, space, instances);
  await Promise.allSettled(left.running.map(async (rec) => {
    if ((await stopHeldSeat(root, rec.id)).state !== "not-held" || !childRuns(rec)) return;
    await (await adoptSeat(rec)).releaseConfirmed();
    await stopHeldSeat(root, rec.id);
  }));
  return { ...left, running: left.running.filter(childRuns) };
}
