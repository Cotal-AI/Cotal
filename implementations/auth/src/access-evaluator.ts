/**
 * The access evaluator of SPEC 15.3: one pure function over committed policy records and the
 * membership, identity and launch facts the caller has read. No I/O, no clock, no broker. The
 * lowering, the trusted reader and the store's forbidden-`access` checks all call it, and the
 * decisions it returns are plain data.
 */

import { patternsOverlap } from "@cotal-ai/core";
import { CLOSURE_LIMIT, holders, sourcesAt } from "./access-grants.js";
import type { AccessCall, AccessInstance } from "./access-call.js";
import { channelNames, forbids, hittingForbidRules, ownerOf, principalKey, type FixpointObserver, type Records } from "./access-match.js";
import { readInput, readQueries, readRecords } from "./access-records.js";
import { rowsFor } from "./access-rows.js";

type PersonKey = string;

export type AccessPrincipal =
  | { readonly kind: "person"; readonly id: PersonKey }
  | { readonly kind: "agent"; readonly agentUid: string };

export type AccessObject =
  | { readonly kind: "channel"; readonly id: string }
  | { readonly kind: "person"; readonly id: PersonKey }
  | { readonly kind: "agent"; readonly id: string }
  | { readonly kind: "endpoint"; readonly id: readonly [name: string, owner: PersonKey] };

export type { AccessCall, AccessInstance };

export type AccessAction = "read" | "post" | "tags" | "access" | AccessCall;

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
  /** The endpoint instances the registry holds, each with the commands its current contract lists. A `call` grant holds only for a listed one, so an input without the list grants no call. A forbid never reads it. */
  readonly instances?: readonly AccessInstance[];
};

export type AccessReason = "granted" | "forbidden" | "ungranted";

/** Deciding sources are unfiltered. Callers must hide any sources the reader is not allowed to see. */
export type AccessDecision = AccessQuery & {
  readonly allowed: boolean;
  readonly reason: AccessReason;
  /** Rule IDs in sorted order, followed by any deciding base grants in stable order. */
  readonly by: readonly (string | Pick<AccessBaseGrant, "source" | "which">)[];
};

function grantedBy(records: Records, { subject, action, object }: AccessQuery): AccessDecision["by"] {
  const { grants, rules } = sourcesAt(records, action, subject, object);
  const base = grants.map(({ source, which }) => ({ source, which }));
  // The parsed selectors have a canonical field order, so this also orders grants without IDs.
  base.sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return [...rules.map(rule => rule.id).sort(), ...base];
}

/** Decide one already-validated query against one already-read snapshot. */
export function decideFromRecords(records: Records, query: AccessQuery): AccessDecision {
  const { subject, action, object } = query;
  if (forbids(records, subject, action, object)) {
    const by = hittingForbidRules(records, subject, action, object).map(rule => rule.id).sort();
    return { subject, action, object, allowed: false, reason: "forbidden", by };
  }
  const allowed = holders(records, action, object).has(principalKey(subject));
  return { subject, action, object, allowed, reason: allowed ? "granted" : "ungranted", by: allowed ? grantedBy(records, query) : [] };
}

/** The channel rows one action compiles to for a principal, as channel names and patterns (SPEC 15.4). */
export type ChannelRowSet = {
  /** Exact `which` IDs the principal holds. Only these may confer a foreign payload read. */
  readonly exact: readonly string[];
  /** One name for each match of a channel-side tag condition or `same`. */
  readonly literals: readonly string[];
  /** Patterns whose rule has the same effect for every name under them. */
  readonly patterns: readonly string[];
  readonly deny: readonly string[];
};

export type ChannelRows = {
  readonly read: ChannelRowSet;
  readonly post: ChannelRowSet;
  /** The read patterns and names whose history create a read forbid overlaps. No create row is issued for them, so a reader that holds the forbidden messages serves them. */
  readonly trustedReaderNames?: readonly string[];
  /** The actors of the principal's owner whose event channel a read forbid leaves open. */
  readonly eventActors: readonly string[];
};

/** A pattern the rows cannot hold whole: the evaluator refuses part of it by `deny` and allows `allowedInside`, and a deny row would also refuse those. The compile leaves the pattern out of the rows. */
export type ChannelGap = {
  readonly action: "read" | "post";
  readonly pattern: string;
  readonly deny: readonly string[];
  readonly allowedInside: readonly string[];
};

/**
 * What the compile returns. Only `complete` carries `rows`, the evaluator's whole decision. `partial`
 * carries `narrower`, the rows that remain once each gap's pattern is left out, and the gaps: a name
 * under a gap that the records do not name has no row although the evaluator may allow it.
 * `over-limit` carries no rows: the patterns that can matter to this principal, with their
 * intersections, pass `limit`.
 */
export type ChannelRowsResult =
  | { readonly kind: "complete"; readonly rows: ChannelRows }
  | { readonly kind: "partial"; readonly narrower: ChannelRows; readonly unrepresentable: readonly ChannelGap[] }
  | { readonly kind: "over-limit"; readonly limit: number };

/** The records of an evaluation without queries, the actors of the principal's owner, and the channels that exist, which orders rows later and changes none. */
export type ChannelRowsInput = Omit<AccessInput, "queries"> & {
  readonly ownerActors: readonly string[];
  readonly existingChannels?: readonly string[];
  /** Told of each fixpoint the compile runs, so a test can count them. It changes no row. */
  readonly observe?: FixpointObserver;
};

/**
 * Compile one principal after the snapshot has already been read and indexed. This is the body of
 * `compileChannelRows` after record reading, shared by comparisons that must read each snapshot once.
 */
export function compileChannelRowsFromRecords(records: Records, ownerActors: readonly string[], subject: AccessPrincipal): ChannelRowsResult {
  readQueries(records, [{ subject, action: "read", object: { kind: "channel", id: "any" } }]);
  const names = channelNames(records);
  const decideOne = (query: AccessQuery): AccessDecision => decideFromRecords(records, query);
  const owner = ownerOf(records, subject);
  const open = (actor: string): boolean => !forbids(records, subject, "read", { kind: "channel", id: `events.${owner}.${actor}` });
  const readRows = rowsFor(records, decideOne, subject, "read", names);
  const postRows = rowsFor(records, decideOne, subject, "post", names);
  if (readRows.kind === "over-limit" || postRows.kind === "over-limit") return { kind: "over-limit", limit: CLOSURE_LIMIT };
  const { set: read, gaps: readGaps } = readRows, { set: post, gaps: postGaps } = postRows;
  const rows: ChannelRows = {
    read,
    post,
    trustedReaderNames: sortedUnique([...read.exact, ...read.literals, ...read.patterns].filter(name => read.deny.some(deny => patternsOverlap(name, deny, records.pluginChannelsEnabled)))),
    eventActors: ownerActors.filter(open),
  };
  const gaps = [...readGaps, ...postGaps];
  return gaps.length === 0 ? { kind: "complete", rows } : { kind: "partial", narrower: rows, unrepresentable: gaps };
}

/**
 * The live channel rows of one principal, compiled from the records `evaluateAccess` reads, by the
 * same `decide`, `forbids` and `holders`. Candidate names come from the tag assignments and the exact
 * IDs in the records, so a channel's existence changes no row. Only the patterns that can supply the
 * principal, or forbid it, are intersected. Returns `partial` when a pattern the evaluator allows in
 * part cannot be a row, and `over-limit` when those patterns pass the limit. Throws, releasing no row, when any record or the principal is unreadable.
 */
export function compileChannelRows(input: ChannelRowsInput, subject: AccessPrincipal): ChannelRowsResult {
  const { ownerActors, existingChannels: _existingChannels, observe, ...stored } = input;
  const snapshot = readInput({ ...stored, queries: [] });
  const records: Records = { ...readRecords(snapshot), ...(observe === undefined ? {} : { observe }) };
  return compileChannelRowsFromRecords(records, ownerActors, subject);
}

const sortedUnique = (items: readonly string[]): string[] => [...new Set(items)].sort();

/** One decision per query, in query order. Throws, releasing no decision, when any record is unreadable. */
export function evaluateAccess(input: AccessInput): readonly AccessDecision[] {
  const snapshot = readInput(input);
  const records = readRecords(snapshot);
  return readQueries(records, snapshot.queries).map(query => decideFromRecords(records, query));
}
