/** The two names of one saved session on its way to another computer (SPEC 13.22): what they are called, what each
 *  may do and how long they can live. The space's host gives them out, a Manager holds them, and no agent runs
 *  under them. */
import type { EpCapability } from "./endpoint-grants.js";
import { ARTIFACTS_CAPABILITY, ARTIFACTS_READ_CAPABILITY } from "./endpoint-grants.js";
import { ARTIFACTS_ENDPOINT } from "./artifacts-contract.js";

/** `in` receives the session on the target, `out` sends it from the source. */
export type SessionTransferSide = "in" | "out";

/** The longest a transfer, and so either name, can live after the host gave the name out. */
export const SESSION_TRANSFER_MAX_MS = 2 * 60 * 60_000;
export const SESSION_TRANSFER_ID = /^[0-9a-f]{32}$/;
const NAME = /^transfer_([0-9a-f]{32})_(in|out)$/;

/** The Manager command whose request admits each side's name, and the one capability that name holds. */
export const SESSION_TRANSFER_SIDES = Object.freeze({
  in: Object.freeze({ command: "chat-receive", capability: ARTIFACTS_READ_CAPABILITY }),
  out: Object.freeze({ command: "chat-send", capability: ARTIFACTS_CAPABILITY }),
} as const);

/** The receiver of a transfer as the space's host recorded it. The host sends it with the source's name, and the
 *  source compares it with what it was asked for before it stores a byte. */
export interface SessionTransferReceiver { transfer: string; owner: string; instanceId: string; lifecycleUid: string }

export function sessionTransferActor(transfer: string, side: SessionTransferSide): string {
  if (!SESSION_TRANSFER_ID.test(transfer)) throw new Error("a session transfer ID is 32 lowercase hexadecimal digits");
  return `transfer_${transfer}_${side}`;
}

/** The transfer and side that a name is reserved for, or undefined for every other name. */
export function sessionTransferOf(actor: string): { transfer: string; side: SessionTransferSide } | undefined {
  const match = NAME.exec(actor);
  return match ? { transfer: match[1]!, side: match[2] as SessionTransferSide } : undefined;
}

/** Whether a grant is exactly what `side`'s name holds: its one capability, and no channel, role or label. */
export function isSessionTransferGrant(side: SessionTransferSide, grant: { scope: readonly string[]; allowSubscribe: readonly string[]; allowPublish: readonly string[]; role?: string; label?: string }): boolean {
  return grant.scope.length === 1 && grant.scope[0] === SESSION_TRANSFER_SIDES[side].capability &&
    grant.allowSubscribe.length === 0 && grant.allowPublish.length === 0 && grant.role === undefined && grant.label === undefined;
}

/** The rows of a name's credential. The source stores a file, shares it and ends the share. The target opens what was
 *  shared with it and ends the share. Neither can send a message, call another endpoint or list a file. */
export function sessionTransferCallerCapabilities(side: SessionTransferSide): EpCapability[] {
  const commands = side === "out" ? ["put-begin", "put-chunk", "put-commit", "share"] : ["fetch-begin", "fetch-chunk"];
  return ["describe", ...commands, "unshare"].map((command) => ({ endpoint: ARTIFACTS_ENDPOINT, command }));
}
