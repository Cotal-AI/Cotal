import { connect } from "node:net";
import { socketPath, type SeatRecord } from "./record.js";
import { identityVerdict } from "./reap.js";

const ANSWER_MS = 2_000;

/** Whether something may listen at `path`. Only a refused connection and a missing socket say that nothing does. */
export function mayListen(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(path);
    const timer = setTimeout(() => answer(true), ANSWER_MS);
    const answer = (listens: boolean) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(listens);
    };
    sock.once("connect", () => answer(true));
    sock.once("error", (e) => answer(!["ECONNREFUSED", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")));
  });
}

/** Whether the custodian of `rec` runs where this process can't see it. Containers on one computer share the boot
 *  identity but number their processes separately, so a pid that is free or taken here proves nothing about a
 *  record from another container. The seat's socket does: only a living custodian answers on it. */
export async function custodianElsewhere(root: string, rec: SeatRecord): Promise<boolean> {
  return rec.custodianStart !== undefined && identityVerdict(rec.custodianPid, rec.custodianStart) === "gone" &&
    await mayListen(socketPath(root, rec.id));
}
