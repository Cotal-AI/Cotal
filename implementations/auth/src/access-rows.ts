/**
 * The channel rows of SPEC 15.4 for one principal and action. Every decision is the evaluator's own:
 * a name or a region of names is allowed when `decide` says so, and a forbid applies through `forbidRules`.
 */
import { channelInAllow, eventChannelPrincipal, patternCovers } from "@cotal-ai/core";
import type { AccessAction, AccessDecision, AccessObject, AccessPrincipal, AccessQuery, ChannelGap, ChannelRowSet } from "./access-evaluator.js";
import { payloadHolders, relevantClosure, sourcesAt, uniformPattern } from "./access-grants.js";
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

/** A set of channel names that the records treat alike: a recorded name, or the names under a closure pattern and under no closure pattern inside it. */
type Region = { readonly pattern: string; readonly allowed: boolean };

const allows = (decide: Decide, subject: AccessPrincipal, action: AccessAction, name: string): boolean =>
  decide({ subject, action, object: { kind: "channel", id: name } }).allowed;

/** A name under `pattern` and under no closure pattern inside it, or undefined when there is none. Only the depth under a final `>` varies, so each depth up to one past the deepest closure pattern is tried. */
export function atomName(pattern: string, closure: readonly string[], plugin: boolean, fresh: string, depth: number): string | undefined {
  const inner = closure.filter(other => other !== pattern && patternCovers(pattern, other, plugin));
  const tokens = pattern.split(".");
  const open = tokens[tokens.length - 1] === ">";
  for (let rest = open ? 1 : 0; rest <= (open ? depth : 0); rest++) {
    const name = tokens.flatMap(token => (token === ">" ? Array<string>(rest).fill(fresh) : [token === "*" ? fresh : token])).join(".");
    if (channelInAllow([pattern], name, plugin) && !channelInAllow(inner, name, plugin)) return name;
  }
  return undefined;
}

/** The regions the records tell apart for the subject, each decided by the evaluator at one of its names. */
function regionsOf(records: Records, decide: Decide, subject: AccessPrincipal, action: AccessAction, names: readonly string[], closure: readonly string[]): Region[] {
  const plugin = records.pluginChannelsEnabled;
  const used = new Set([...closure, ...names].flatMap(text => text.split(".")));
  let serial = 0;
  while (used.has(`zz${serial}`)) serial++;
  const depth = Math.max(0, ...closure.map(pattern => pattern.split(".").length)) + 1;
  const regions: Region[] = names.map(name => ({ pattern: name, allowed: allows(decide, subject, action, name) }));
  for (const pattern of closure) {
    const name = atomName(pattern, closure, plugin, `zz${serial}`, depth);
    if (name !== undefined) regions.push({ pattern, allowed: allows(decide, subject, action, name) });
  }
  return regions;
}

/** The widest regions under `pattern` that the evaluator refuses, or the gap when it allows part of one of them: a deny row covers everything under it. */
function denyUnder(regions: readonly Region[], pattern: string, plugin: boolean): { readonly deny: string[] } | { readonly gap: Omit<ChannelGap, "action"> } {
  const inside = regions.filter(region => region.pattern !== pattern && patternCovers(pattern, region.pattern, plugin));
  const refused = inside.filter(region => !region.allowed).map(region => region.pattern);
  const widest = refused.filter(denied => !refused.some(other => other !== denied && patternCovers(other, denied, plugin)));
  const allowedInside = inside.filter(region => region.allowed && widest.some(denied => patternCovers(denied, region.pattern, plugin))).map(region => region.pattern);
  return allowedInside.length > 0 ? { gap: { pattern, deny: sorted(widest), allowedInside: sorted(allowedInside) } } : { deny: sorted(widest) };
}

type PatternRows = Pick<ChannelRowSet, "patterns" | "deny"> & { readonly gaps: readonly ChannelGap[] };

/** The widest patterns the subject holds whole, each with the regions under it that it is refused. A pattern whose refused regions hold allowed ones has no row and is returned as a gap, and the narrower patterns inside it are taken in its place. */
function patternRows(records: Records, decide: Decide, subject: AccessPrincipal, action: ChannelGap["action"], names: readonly string[], closure: readonly string[]): PatternRows {
  const plugin = records.pluginChannelsEnabled;
  const regions = regionsOf(records, decide, subject, action, names, closure);
  let pending = sorted(regions.filter(region => region.allowed && closure.includes(region.pattern)).map(region => region.pattern));
  const patterns: string[] = [], deny: string[] = [], gaps: ChannelGap[] = [];
  while (pending.length > 0) {
    const top = pending.filter(pattern => !pending.some(other => other !== pattern && patternCovers(other, pattern, plugin)));
    if (top.length === 0) throw new Error("channel row compile: patterns that cover each other");
    for (const pattern of top) {
      const under = denyUnder(regions, pattern, plugin);
      if ("gap" in under) {
        gaps.push({ action, ...under.gap });
        continue;
      }
      patterns.push(pattern);
      deny.push(...under.deny);
    }
    pending = pending.filter(pattern => !top.includes(pattern) && !patterns.some(row => patternCovers(row, pattern, plugin)));
  }
  return { patterns: sorted(patterns), deny: sorted(deny), gaps };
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

type ActionRows = { readonly kind: "rows"; readonly set: ChannelRowSet; readonly gaps: readonly ChannelGap[] } | { readonly kind: "over-limit" };

/** The rows of one action and the patterns they cannot hold whole, or over-limit when the patterns that matter to the subject pass the limit. */
export function rowsFor(records: Records, decide: Decide, subject: AccessPrincipal, action: ChannelGap["action"], names: readonly string[]): ActionRows {
  const closure = relevantClosure(records, subject, action);
  if (closure.kind === "over-limit") return closure;
  const { patterns, deny, gaps } = patternRows(records, decide, subject, action, names, closure.patterns);
  return { kind: "rows", set: { ...nameRows(records, decide, subject, action, names, patterns), patterns, deny: sorted([...deny, ...denyRows(records, subject, action, names)]) }, gaps };
}
