/**
 * The access evaluator of SPEC 15.3: one pure function over committed policy records and the
 * membership, identity and launch facts the caller has read. No I/O, no clock, no broker. The
 * lowering, the trusted reader and the store's forbidden-`access` checks all call it, and the
 * decisions it returns are plain data.
 */

import { holders } from "./access-grants.js";
import { forbids, principalKey, type Records } from "./access-match.js";
import { readInput, readQueries, readRecords } from "./access-records.js";

type PersonKey = string;

export type AccessPrincipal =
  | { readonly kind: "person"; readonly id: PersonKey }
  | { readonly kind: "agent"; readonly agentUid: string };

export type AccessObject =
  | { readonly kind: "channel"; readonly id: string }
  | { readonly kind: "person"; readonly id: PersonKey }
  | { readonly kind: "agent"; readonly id: string }
  | { readonly kind: "endpoint"; readonly id: readonly [name: string, owner: PersonKey] };

export type AccessAction = "read" | "post" | "tags" | "access";

export type AccessAssignment = {
  readonly v: 1;
  readonly object: AccessObject;
  readonly tag: string;
  readonly writerOwner: PersonKey;
  readonly addedBy: AccessPrincipal;
  readonly addedAt: number;
};

type AccessKind = AccessObject["kind"];

/** A selector without tags: the one object with that ID, a channel pattern, or every object of a kind other than channel. */
export type AccessTarget =
  | { readonly kind: Exclude<AccessKind, "channel"> }
  | { readonly kind: AccessKind; readonly id: string | readonly [name: string, owner: PersonKey] }
  | { readonly kind: "channel"; readonly pattern: string };

export type AccessSelector = AccessTarget | { readonly kind: AccessKind; readonly tags: readonly string[] };

export type AccessRule = {
  readonly v: 1;
  readonly id: string;
  readonly who: AccessSelector;
  readonly action: AccessAction;
  readonly which: AccessSelector;
  readonly same?: readonly string[];
  readonly effect: "may" | "may-not";
  readonly author: AccessPrincipal;
  readonly authorOwner: PersonKey;
  readonly reach: "space" | "owner";
  readonly spaceOwnerTags: boolean;
  readonly createdAt: number;
};

/** A person with a recorded membership, active or ended. */
export type AccessPerson = { readonly key: PersonKey; readonly active: boolean; readonly spaceOwner: boolean };

/** An entity that started a run: a person or an agent. */
export type AccessEntry = { readonly kind: "person"; readonly id: string } | { readonly kind: "agent"; readonly id: string };

/**
 * An agent's identity record. `startChain` is the managed row's recorded chain, nearest starter
 * first and the root last. A live record carries one; a retired record may have none.
 */
export type AccessAgent =
  | { readonly agentUid: string; readonly owner: PersonKey; readonly active: true; readonly startChain: readonly AccessEntry[] }
  | { readonly agentUid: string; readonly owner: PersonKey; readonly active: false; readonly startChain?: readonly AccessEntry[] };

/**
 * A grant that no rule supplies. A `standing` grant comes from the space's authority or membership
 * and needs only a live principal. A `launch` grant needs a live agent whose owner is an active
 * member, and holds only while the agent's starting agent holds the same access.
 */
export type AccessBaseGrant = {
  readonly source: "standing" | "launch";
  readonly principal: AccessPrincipal;
  readonly action: AccessAction;
  readonly which: AccessTarget;
};

export type AccessQuery = {
  readonly subject: AccessPrincipal;
  readonly action: AccessAction;
  readonly object: AccessObject;
};

/** Records are `unknown` so that the evaluator, not the caller, decides whether one is readable. */
export type AccessInput = {
  readonly rules: readonly unknown[];
  readonly assignments: readonly unknown[];
  readonly people: readonly AccessPerson[];
  readonly agents: readonly AccessAgent[];
  readonly grants: readonly AccessBaseGrant[];
  readonly queries: readonly AccessQuery[];
  /** Whether the space routes plugin channels (SPEC 7.1). Required: an input whose flag is not a boolean is refused. */
  readonly pluginChannelsEnabled: boolean;
};

export type AccessReason = "granted" | "forbidden" | "ungranted";

export type AccessDecision = AccessQuery & { readonly allowed: boolean; readonly reason: AccessReason };

function decide(records: Records, query: AccessQuery): AccessDecision {
  const { subject, action, object } = query;
  if (forbids(records, subject, action, object)) return { subject, action, object, allowed: false, reason: "forbidden" };
  const allowed = holders(records, action, object).has(principalKey(subject));
  return { subject, action, object, allowed, reason: allowed ? "granted" : "ungranted" };
}

/** One decision per query, in query order. Throws, releasing no decision, when any record is unreadable. */
export function evaluateAccess(input: AccessInput): readonly AccessDecision[] {
  const snapshot = readInput(input);
  const records = readRecords(snapshot);
  return readQueries(records, snapshot.queries).map(query => decide(records, query));
}
