/**
 * The channel rows of SPEC 15.4 for one principal and action. Every decision is the evaluator's own:
 * a name is allowed when `decide` says so, a forbid applies through `forbidRules`, and who holds what
 * comes from the supplying selectors `holders` itself reads (access-grants.ts).
 */
import { channelInAllow, eventChannelPrincipal, patternCovers } from "@cotal-ai/core";
import type { AccessAction, AccessDecision, AccessObject, AccessPrincipal, AccessQuery, ChannelRowSet } from "./access-evaluator.js";
import { patternHolders, payloadHolders, selectorPattern, sourcesAt, sourcesOf, uniformPattern } from "./access-grants.js";
import { forbidHits, forbidReaches, forbidRules, principalKey, type Records } from "./access-match.js";

export type Decide = (query: AccessQuery) => AccessDecision;

const sorted = (items: Iterable<string>): string[] => [...new Set(items)].sort();

/** A forbid with no channel-side condition and no `same` denies its pattern. Any other forbid, an exact ID included, denies each name it matches. */
function denyRows(records: Records, subject: AccessPrincipal, action: AccessAction, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const forbid of forbidRules(records, subject, action)) {
    if (!forbidReaches(records, forbid)) continue;
    const { which, same } = forbid.rule;
    if ("pattern" in which && same === undefined) out.push(which.pattern);
    else out.push(...names.filter(name => forbidHits(records, forbid, { kind: "channel", id: name })));
  }
  return sorted(out);
}

/** The widest patterns inside `pattern` that the rule's author and the subject both hold whole. */
function authorCoverage(records: Records, action: AccessAction, subject: AccessPrincipal, author: AccessPrincipal, pattern: string): string[] {
  const plugin = records.pluginChannelsEnabled;
  const { grants, rules } = sourcesOf(records, action, author);
  const found = [...grants.map(grant => selectorPattern(grant.which)), ...rules.map(({ rule }) => uniformPattern(rule))];
  const within = sorted(found.filter((q): q is string => q !== undefined && q !== pattern && patternCovers(pattern, q, plugin)));
  const held = within.filter(q => {
    const holding = patternHolders(records, action, q, subject);
    return holding.has(principalKey(author)) && holding.has(principalKey(subject));
  });
  return held.filter(q => !held.some(other => other !== q && patternCovers(other, q, plugin)));
}

/** The patterns whose rule has the same effect for every name under them, and that the subject holds whole. */
function patternRows(records: Records, subject: AccessPrincipal, action: AccessAction): string[] {
  const { grants, rules } = sourcesOf(records, action, subject);
  const holds = (pattern: string): boolean => patternHolders(records, action, pattern, subject).has(principalKey(subject));
  const out: string[] = [];
  for (const grant of grants) {
    const pattern = selectorPattern(grant.which);
    if (pattern !== undefined && holds(pattern)) out.push(pattern);
  }
  for (const { rule } of rules) {
    const pattern = uniformPattern(rule);
    if (pattern === undefined) continue;
    if (holds(pattern)) out.push(pattern);
    else out.push(...authorCoverage(records, action, subject, rule.author, pattern));
  }
  return sorted(out);
}

/** An exact row carries the payload rail of an event channel, so it needs payload authority over that name. */
function carriesPayload(records: Records, subject: AccessPrincipal, action: AccessAction, object: AccessObject): boolean {
  const principal = action === "read" && object.kind === "channel" ? eventChannelPrincipal(object.id) : null;
  return principal === null || payloadHolders(records, object, principal.owner).has(principalKey(subject));
}

/** An exact grant gives an exact row. A name a tag condition or `same` matches, or that no pattern row covers, gives a literal row, and so does an exact grant without payload authority. */
function nameRows(records: Records, decide: Decide, subject: AccessPrincipal, action: AccessAction, names: readonly string[], patterns: readonly string[]): Pick<ChannelRowSet, "exact" | "literals"> {
  const exact: string[] = [], literals: string[] = [];
  for (const name of names) {
    const object = { kind: "channel" as const, id: name };
    if (!decide({ subject, action, object }).allowed) continue;
    const { grants, rules } = sourcesAt(records, action, subject, object);
    if ((grants.some(grant => "id" in grant.which) || rules.some(rule => "id" in rule.which && rule.same === undefined)) && carriesPayload(records, subject, action, object)) exact.push(name);
    else if (rules.some(rule => uniformPattern(rule) === undefined) || !channelInAllow(patterns, name, records.pluginChannelsEnabled)) literals.push(name);
  }
  return { exact: sorted(exact), literals: sorted(literals) };
}

/** `allowNames` are the names a row may allow, and `denyNames` every name a forbid may need to deny. */
export function rowsFor(records: Records, decide: Decide, subject: AccessPrincipal, action: AccessAction, allowNames: readonly string[], denyNames: readonly string[]): ChannelRowSet {
  const patterns = patternRows(records, subject, action);
  return { ...nameRows(records, decide, subject, action, allowNames, patterns), patterns, deny: denyRows(records, subject, action, denyNames) };
}
