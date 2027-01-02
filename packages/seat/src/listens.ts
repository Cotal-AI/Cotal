import { connect } from "node:net";
import { socketPath, type SeatRecord } from "./record.js";
import { identityVerdict } from "./reap.js";

const ANSWER_MS = 2_000;

type Listener = "somebody" | "nobody" | "unclear";

/** Who listens at `path`. Only a refused connection and a missing socket say that nobody does. A timeout and every
 *  other error leave it open. */
function listener(path: string): Promise<Listener> {
  return new Promise((resolve) => {
    const sock = connect(path);
    const timer = setTimeout(() => answer("unclear"), ANSWER_MS);
    const answer = (listens: Listener) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(listens);
    };
    sock.once("connect", () => answer("somebody"));
    sock.once("error", (e) => answer(["ECONNREFUSED", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "") ? "nobody" : "unclear"));
  });
}

/** Whether something may listen at `path`. */
export async function mayListen(path: string): Promise<boolean> {
  return await listener(path) !== "nobody";
}

/** What says that the custodian of `rec` runs or may run where this process can't see it. Undefined when it runs here
 *  or is gone. Containers on one computer share the boot identity but number their processes separately, so a pid
 *  that is free or taken here proves nothing about a record from another container. The seat's socket does: only a
 *  living custodian answers on it. */
export async function elsewhereReason(root: string, rec: SeatRecord): Promise<string | undefined> {
  if (rec.custodianStart === undefined || identityVerdict(rec.custodianPid, rec.custodianStart) !== "gone") return undefined;
  const listens = await listener(socketPath(root, rec.id));
  if (listens === "nobody") return undefined;
  return listens === "somebody" ? "its custodian runs in another container on this computer"
    : "its socket gives no clear answer, so its custodian may run in another container on this computer";
}

/** Whether the custodian of `rec` runs or may run where this process can't see it. {@link elsewhereReason} says why. */
export async function custodianElsewhere(root: string, rec: SeatRecord): Promise<boolean> {
  return await elsewhereReason(root, rec) !== undefined;
}
