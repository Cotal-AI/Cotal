import { capabilityWithin, EpEnvelopeError, eventChannelPrincipal, patternInAllow } from "@cotal-ai/core";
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

export function grantWithin(current: Grant, proposed: Grant, pluginChannelsEnabled = true): boolean {
  return proposed.scope.every(scope => capabilityWithin(current.scope, scope)) && grantFieldsWithin(current, proposed, pluginChannelsEnabled);
}

/** A stored scope word can lower to distinct broker rows even when admission treats it as implied. */
export function grantCutWithin(current: Grant, proposed: Grant & Pick<ActorRow, "owner">, pluginChannelsEnabled = true): boolean {
  return proposed.scope.every(scope => current.scope.includes(scope) || (scope === "artifacts-read" && current.scope.includes("artifacts"))) &&
    grantFieldsWithin(current, proposed, pluginChannelsEnabled) && keepsForeignEventReads(current, proposed);
}

function grantFieldsWithin(current: Grant, proposed: Grant, pluginChannelsEnabled: boolean): boolean {
  return proposed.allowSubscribe.every(channel => attestedChannelWithin(current.allowSubscribe, channel, pluginChannelsEnabled)) &&
    proposed.allowPublish.every(channel => attestedChannelWithin(current.allowPublish, channel, pluginChannelsEnabled)) &&
    (proposed.role === undefined || proposed.role === current.role) &&
    (current.eventPayloads !== false || proposed.eventPayloads === false);
}

export function attestedGrantWithin(current: Grant, proposed: Grant & Pick<ActorRow, "owner">, pluginChannelsEnabled = true): boolean {
  return grantWithin(current, proposed, pluginChannelsEnabled) && keepsForeignEventReads(current, proposed);
}

function keepsForeignEventReads(current: Grant, proposed: Grant & Pick<ActorRow, "owner">): boolean {
  return proposed.allowSubscribe.every(channel => {
    const event = eventChannelPrincipal(channel);
    // Only a literal foreign event channel grants access to its structured payloads.
    return !event || event.owner === proposed.owner || current.allowSubscribe.includes(channel);
  });
}

/** An unchanged legacy channel remains valid even when it cannot be classified on split rails. */
function attestedChannelWithin(current: readonly string[], channel: string, pluginChannelsEnabled: boolean): boolean {
  return current.includes(channel) || patternInAllow(current, channel, pluginChannelsEnabled);
}

const interactiveFields = new Set(["owner", "actor", "lifecycleUid", "scope", "allowSubscribe", "allowPublish", "role", "eventPayloads", "parent", "label", "grantedAt"]);

/** True when `next` holds every right `stored` holds, for the same lifecycle, and only its label may differ otherwise.
 *  Scope words count literally, because a broader word can stand for other broker rows. A field not named here is no widening. */
export function interactiveGrantWidens(stored: Omit<ActorRow, "grantedAt">, next: Omit<ActorRow, "grantedAt">): boolean {
  return [stored, next].every(row => Object.entries(row).every(([field, value]) => value === undefined || interactiveFields.has(field))) &&
    stored.lifecycleUid !== undefined && stored.lifecycleUid === next.lifecycleUid &&
    stored.owner === next.owner && stored.actor === next.actor && stored.parent === next.parent && stored.eventPayloads === next.eventPayloads &&
    (stored.role === undefined || stored.role === next.role) && stored.scope.every(scope => next.scope.includes(scope)) &&
    grantFieldsWithin(next, stored, true) && keepsForeignEventReads(next, stored);
}
