/** Host rules for the two names of a saved session's way to another computer (SPEC 13.22 and 13.6). The host gives
 *  a name out for one request of a person that it observed itself, and the name holds one file capability. The
 *  name's managed row is the whole record: the owner, the transfer and its side, the Manager by its custody, the
 *  lifecycle, and the time the host wrote it. */
import { EpEnvelopeError, isSessionTransferGrant, parsePrincipalKey, sessionTransferActor, sessionTransferOf, SESSION_TRANSFER_SIDES, type RemoteManagedAgentEnrollmentRequest, type SessionTransferReceiver } from "@cotal-ai/core";
import { findActorUnified, findManagedActor, sessionTransferStands } from "./ledger.js";

const refuse = (message: string): never => { throw new EpEnvelopeError("permission-denied", message, undefined, "not-executed"); };

/** The Manager command an enrollment of this name has to answer: the one of its side for a transfer's name, and
 *  `spawn` for every other. Refuses a transfer's name that asks for anything but its one capability. */
export function admittingCommand(r: RemoteManagedAgentEnrollmentRequest): string {
  const t = r.target, transfer = sessionTransferOf(t.actor);
  if (transfer === undefined) return "spawn";
  const { subscribe = [], allowSubscribe = [], allowPublish = [], capabilities: scope = [], role, label } = t;
  if (r.spawn === undefined || r.spawn.runId !== undefined || subscribe.length > 0 || t.eventPayloads !== undefined ||
      !isSessionTransferGrant(transfer.side, { scope, allowSubscribe, allowPublish, role, label }))
    refuse("a session transfer's name is given out only for a person's own request, with its side's file capability and nothing else (SPEC 13.22)");
  return SESSION_TRANSFER_SIDES[transfer.side].command;
}

/** What the host knows about a transfer when it gives a name out for it: that `parent` is a person, and for the
 *  source the receiver that stands at the target. Undefined for the target's own name and for every other name. */
export function sessionTransferReceiver(dir: string, owner: string, actor: string, parent: string, now = Date.now()): SessionTransferReceiver | undefined {
  const transfer = sessionTransferOf(actor);
  if (transfer === undefined) return undefined;
  const asked = parsePrincipalKey(parent);
  if (asked === null || findActorUnified(dir, asked.owner, asked.actor)?.kind !== "interactive")
    refuse("only a person can move a saved session to another computer (SPEC 13.22)");
  if (transfer.side === "in") return undefined;
  const row = findManagedActor(dir, owner, sessionTransferActor(transfer.transfer, "in"));
  if (row?.lifecycleUid === undefined || row.sessionTransfer?.side !== "in" || row.custody?.kind !== "remote-manager" || !sessionTransferStands(row, now))
    return refuse("no computer of this person waits for this session transfer (SPEC 13.22)");
  return { transfer: transfer.transfer, owner, instanceId: row.custody.instanceId, lifecycleUid: row.lifecycleUid };
}
