import { EpEnvelopeError, patternInAllow } from "@cotal-ai/core";
import type { ActorRow } from "./ledger.js";

/** Only these grant fields can change. Omission retains a field; null removes the role. */
export interface AttestedGrantRestriction {
  scope?: readonly string[];
  allowSubscribe?: readonly string[];
  allowPublish?: readonly string[];
  role?: string | null;
  eventPayloads?: false;
}

type Grant = Pick<ActorRow, "scope" | "allowSubscribe" | "allowPublish" | "role" | "eventPayloads">;

const grantFields = ["scope", "allowSubscribe", "allowPublish", "role", "eventPayloads"];

export function assertAttestedRestriction(restriction: AttestedGrantRestriction): void {
  if (!restriction || typeof restriction !== "object" || Array.isArray(restriction) ||
      !Object.keys(restriction).every(key => grantFields.includes(key)))
    throw new EpEnvelopeError("bad-request", "An attested grant restriction can name only grant fields.");
  if (restriction.role !== undefined && restriction.role !== null && typeof restriction.role !== "string")
    throw new EpEnvelopeError("bad-request", "The role restriction must name the current role or remove it.");
  if (restriction.eventPayloads !== undefined && restriction.eventPayloads !== false)
    throw new EpEnvelopeError("bad-request", "An event payload restriction can only be added.");
  for (const list of [restriction.scope, restriction.allowSubscribe, restriction.allowPublish]) {
    if (list !== undefined && (!Array.isArray(list) || list.some(value => typeof value !== "string")))
      throw new EpEnvelopeError("bad-request", "An attested grant restriction requires lists of strings.");
  }
}

export function restrictAttestedGrant(row: ActorRow, restriction: AttestedGrantRestriction): ActorRow {
  const next = { ...row,
    scope: [...(restriction.scope ?? row.scope)],
    allowSubscribe: [...(restriction.allowSubscribe ?? row.allowSubscribe)],
    allowPublish: [...(restriction.allowPublish ?? row.allowPublish)],
  };
  if (restriction.role === null) delete next.role;
  else if (restriction.role !== undefined) next.role = restriction.role;
  if (restriction.eventPayloads === false) next.eventPayloads = false;
  return next;
}

export function attestedGrantWithin(current: Grant, proposed: Grant): boolean {
  return proposed.scope.every(scope => current.scope.includes(scope)) &&
    proposed.allowSubscribe.every(channel => attestedChannelWithin(current.allowSubscribe, channel)) &&
    proposed.allowPublish.every(channel => attestedChannelWithin(current.allowPublish, channel)) &&
    (proposed.role === undefined || proposed.role === current.role) &&
    (current.eventPayloads !== false || proposed.eventPayloads === false);
}

/** An unchanged legacy channel remains valid even when it cannot be classified on split rails. */
export function attestedChannelWithin(current: readonly string[], channel: string): boolean {
  return current.includes(channel) || patternInAllow(current, channel, true);
}
