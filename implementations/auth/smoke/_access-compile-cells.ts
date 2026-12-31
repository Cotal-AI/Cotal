/**
 * Cells for the row compile (SPEC 15.4): the compiled rows are the evaluator's decision, so every cell
 * from 88 to 90c compiles the records of each state it builds and asserts, inside the cell, that the rows and
 * evaluateAccess agree on every recorded and unrecorded name it touches, and that the compile is
 * complete. Cells 91 and 91b compile no rows: they read sourcesAt, which the rows read, on the records
 * evaluateAccess decides from. Every cell carries its control in the same run. The cells that show a limit of the rows
 * (88d, 88g) assert a partial compile and name each name on which the rows and evaluateAccess differ.
 *
 *  cell 88   a forbid keeps every widest sub-pattern that the author and the subject hold, and never widens a list
 *  cell 88b  a pattern an author holds through a chain of rules reaches the subject
 *  cell 88c  a pattern that two rules share reaches the subject
 *  cell 88d  the limit: an allowed region inside a refused one inside a held pattern drops the wider pattern
 *  cell 88g  a recorded name in the dropped part keeps its literal row, and a name no record names has none
 *  cell 88e  a pattern is judged at a name of its own region, not at a name of a narrower pattern
 *  cell 88f  a principal that nothing supplies is complete with no allow row beside 257 stored patterns, and one that holds 257 is over-limit
 *  cell 88h  n patterns that each fix one position have a closure of 2^n-1 patterns, and the bound is per principal
 *  cell 88i  the pattern of a rule whose author holds nothing is in the closure and gives no allow row
 *  cell 89   a launch grant keeps its pattern while its spawner is forbidden, and a forbid outside its chain is a deny
 *  cell 90   a forbid names a row for the principals it does not reach, and a forbid on an author removes the pattern it supplies
 *  cell 90b  a forbid on an unrelated principal changes no row of T and C, and a forbid that reaches T removes the name
 *  cell 90c  with the plugin route on, a chat pattern covers no plugin channel
 *  cell 91   sourcesAt names no grant for a call on an instance nobody registered
 *  cell 91b  sourcesAt names no grant and no rule for a principal that a forbid reaches
 */
import { channelInAllow, patternCovers, subjectMatches } from "@cotal-ai/core";
import {
  accessInput, addAgent, addPerson, addRule, addTag, agent, agentId, agentObject, agentTags, channelId, channelObject, channelPattern, completeRows, compileInput,
  emptyFixture, launch, person, personId, standing, type Fixture,
} from "./_access-lowering-fixture.js";
import { relevantClosure, sourcesAt } from "../src/access-grants.js";
import type { Records } from "../src/access-match.js";
import { readInput, readRecords } from "../src/access-records.js";
import { compileChannelRows, evaluateAccess, type AccessCall, type AccessInstance, type AccessObject, type AccessPrincipal, type AccessQuery, type AccessSelector, type AccessTarget, type ChannelGap, type ChannelRowSet, type ChannelRowsResult } from "../src/access-evaluator.js";
import type { Ck } from "./_access-history-live.js";

type Cell = (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;

type Shape = { readonly exact: string[]; readonly literals: string[]; readonly patterns: string[]; readonly deny: string[] };

const shape = (rows: ChannelRowSet): Shape => ({ exact: [...rows.exact], literals: [...rows.literals], patterns: [...rows.patterns], deny: [...rows.deny] });
const want = (parts: Partial<Shape>): Shape => ({ exact: [], literals: [], patterns: [], deny: [], ...parts });

const rowsOf = (f: Fixture, uid: string): ChannelRowSet => completeRows(compileInput(f), agent(uid)).read;

/** The compile of the agent's records, whatever its kind. */
const compiled = (f: Fixture, uid: string): ChannelRowsResult => compileChannelRows(compileInput(f), agent(uid));

/** The read rows of a partial compile, and the gaps it names. Any other kind fails the cell. */
function partialOf(f: Fixture, uid: string): { readonly read: ChannelRowSet; readonly gaps: readonly ChannelGap[] } {
  const result = compiled(f, uid);
  if (result.kind !== "partial") throw new Error(`the compile is ${result.kind}, not partial`);
  return { read: result.narrower.read, gaps: result.unrepresentable };
}

/** Every allow subject of `after` is inside one of `before`, and every deny of `before` stays. */
function covered(before: ChannelRowSet, after: ChannelRowSet): boolean {
  const named = [...before.exact, ...before.literals];
  const allowed = (name: string): boolean => named.includes(name) || channelInAllow(before.patterns, name);
  return [...after.exact, ...after.literals].every(allowed)
    && after.patterns.every(pattern => before.patterns.some(wide => patternCovers(wide, pattern)))
    && before.deny.every(denied => after.deny.includes(denied));
}

/** Does the row set allow the name? Patterns and denies are read by the rail rule the evaluator uses. */
function rowAllows(rows: ChannelRowSet, name: string, plugin: boolean): boolean {
  const inRows = [...rows.exact, ...rows.literals].includes(name) || channelInAllow(rows.patterns, name, plugin);
  return inRows && !channelInAllow(rows.deny, name, plugin);
}

function decided(f: Fixture, uid: string, names: readonly string[]): boolean[] {
  const queries: AccessQuery[] = names.map(name => ({ subject: agent(uid), action: "read", object: channelObject(name) }));
  return evaluateAccess(accessInput(f, queries)).map(decision => decision.allowed);
}

/** The names on which the rows and evaluateAccess disagree for the agent's read access, each with both answers. */
function splits(f: Fixture, uid: string, names: readonly string[], rows: ChannelRowSet = rowsOf(f, uid)): string[] {
  const answers = decided(f, uid, names);
  return names.flatMap((name, i) => {
    const evaluator = answers[i];
    if (evaluator === undefined) throw new Error(`no decision for ${name}`);
    const held = rowAllows(rows, name, f.plugin);
    return held === evaluator ? [] : [`${name}: rows ${held ? "allow" : "deny"}, evaluateAccess ${evaluator ? "allows" : "denies"}`];
  });
}

const agree = (ck: Ck, label: string, f: Fixture, uid: string, names: readonly string[]): void =>
  ck.eq(`${label}: the compile is complete and its rows agree with evaluateAccess on ${names.length} names`, { kind: compiled(f, uid).kind, splits: splits(f, uid, names) }, { kind: "complete", splits: [] });

/** O is a space owner who holds every channel. M is a member whom O gave every channel by a rule. */
function world(): { f: Fixture; o: string; m: string } {
  const f = emptyFixture();
  const o = addPerson(f, true), m = addPerson(f);
  standing(f, person(o), "read", { kind: "channel", pattern: ">" });
  byO(f, o, personId(m), channelPattern(">"), "may");
  return { f, o, m };
}

function byO(f: Fixture, o: string, who: AccessSelector, which: AccessSelector, effect: "may" | "may-not"): void {
  addRule(f, { who, action: "read", which, effect, author: person(o), authorOwner: o, reach: "space" });
}

/** The records after O forbids `who` to read `name`. */
function cut(f: Fixture, o: string, who: string, name: string): Fixture {
  const next: Fixture = { ...f, rules: [...f.rules] };
  byO(next, o, agentId(who), channelId(name), "may-not");
  return next;
}

type Team = { readonly f: Fixture; readonly o: string; readonly t: string; readonly u: string };

/** T holds team.a.> and team.b.> by O's rules and gives U `team.>`, or gives every agent tagged `grp:a` `>` when W, who holds `team.a.>`, tagged U. */
function team(kind: "pair" | "wide" | "tagged", wholeW = false): Team {
  const { f, o, m } = world();
  const t = addAgent(f, m), u = addAgent(f, m);
  for (const pattern of kind === "pair" ? ["team.a.>", "team.b.>"] : ["team.a.>", "team.b.>", "team.>"]) byO(f, o, agentId(t), channelPattern(pattern), "may");
  if (kind === "tagged") {
    const w = addAgent(f, m);
    byO(f, o, agentId(w), channelPattern(wholeW ? "team.>" : "team.a.>"), "may");
    f.assignments.push({ v: 1, object: agentObject(u), tag: "grp:a", writerOwner: m, addedBy: agent(w), addedAt: 1_700_000_000_000 });
    addRule(f, { who: agentTags("grp:a"), action: "read", which: channelPattern(">"), effect: "may", author: agent(t), authorOwner: m, reach: "owner" });
  } else {
    addRule(f, { who: agentId(u), action: "read", which: channelPattern("team.>"), effect: "may", author: agent(t), authorOwner: m, reach: "owner" });
  }
  for (const name of ["team.a.lead", "team.b.lead"]) addTag(f, channelObject(name), "kind:lead", o);
  return { f, o, t, u };
}

const LEADS = ["team.a.lead", "team.b.lead"];
const TEAM_NAMES = [...LEADS, "team.a.ghost", "team.a.ghost.deep", "team.b.ghost", "team.b.ghost.deep", "team.c.x"];

function cell88(ck: Ck): void {
  const pair = team("pair");
  const before = rowsOf(pair.f, pair.u);
  const afterCut = cut(pair.f, pair.o, pair.t, "team.b.lead");
  const after = rowsOf(afterCut, pair.u);
  ck.eq("two widest sub-patterns: U carries both before the cut", shape(before), want({ patterns: ["team.a.>", "team.b.>"] }));
  ck.eq("after the cut on one name of them U carries both, with the deny of that name", shape(after), want({ patterns: ["team.a.>", "team.b.>"], deny: ["team.b.lead"] }));
  ck.ok("the lists after the cut are covered by those before", covered(before, after));
  ck.eq("U reads both leads before the cut", decided(pair.f, pair.u, LEADS), [true, true]);
  ck.eq("U reads one lead after the cut and the rows say the same", [decided(afterCut, pair.u, LEADS), LEADS.map(name => rowAllows(after, name, false))], [[true, false], [true, false]]);
  const outside = cut(pair.f, pair.o, pair.t, "team.c.x");
  ck.eq("control: a cut outside both leaves U's lists unchanged", shape(rowsOf(outside, pair.u)), shape(before));
  ck.eq("control: and U's decisions", decided(outside, pair.u, LEADS), [true, true]);
  agree(ck, "pair before the cut", pair.f, pair.u, TEAM_NAMES);
  agree(ck, "pair after the cut", afterCut, pair.u, TEAM_NAMES);
  agree(ck, "control: pair after a cut outside both", outside, pair.u, TEAM_NAMES);

  const wide = team("wide");
  const wideCut = cut(wide.f, wide.o, wide.t, "team.b.lead");
  const wideBefore = rowsOf(wide.f, wide.u), wideAfter = rowsOf(wideCut, wide.u);
  ck.eq("T also holds team.>: U's list is team.> before the cut", shape(wideBefore), want({ patterns: ["team.>"] }));
  ck.eq("and team.> with the deny of the name after it", shape(wideAfter), want({ patterns: ["team.>"], deny: ["team.b.lead"] }));
  ck.ok("the list after the cut is covered by the one before", covered(wideBefore, wideAfter));
  ck.eq("U still reads team.a.lead and not team.b.lead", decided(wideCut, wide.u, LEADS), [true, false]);
  agree(ck, "wide before the cut", wide.f, wide.u, TEAM_NAMES);
  agree(ck, "wide after the cut", wideCut, wide.u, TEAM_NAMES);

  const tagged = team("tagged");
  const taggedCut = cut(tagged.f, tagged.o, tagged.t, "team.b.lead");
  const taggedBefore = rowsOf(tagged.f, tagged.u);
  ck.eq("W holds only team.a.>: U holds only team.a.> although T holds team.>", shape(taggedBefore), want({ patterns: ["team.a.>"] }));
  ck.eq("the cut leaves U's lists unchanged", shape(rowsOf(taggedCut, tagged.u)), shape(taggedBefore));
  ck.eq("U reads team.a.lead and not team.b.lead before the cut", decided(tagged.f, tagged.u, LEADS), [true, false]);
  ck.eq("and after it", decided(taggedCut, tagged.u, LEADS), [true, false]);
  agree(ck, "tagged before the cut", tagged.f, tagged.u, TEAM_NAMES);
  agree(ck, "tagged after the cut", taggedCut, tagged.u, TEAM_NAMES);
  const whole = team("tagged", true);
  const wholeCut = cut(whole.f, whole.o, whole.t, "team.b.lead");
  const wholeBefore = rowsOf(whole.f, whole.u), wholeAfter = rowsOf(wholeCut, whole.u);
  ck.eq("control: W also holds team.>: U's list is team.> before the cut", shape(wholeBefore), want({ patterns: ["team.>"] }));
  ck.eq("control: and team.> with the deny of the name after it", shape(wholeAfter), want({ patterns: ["team.>"], deny: ["team.b.lead"] }));
  ck.ok("control: the list after the cut is covered by the one before", covered(wholeBefore, wholeAfter));
  agree(ck, "control: whole before the cut", whole.f, whole.u, TEAM_NAMES);
  agree(ck, "control: whole after the cut", wholeCut, whole.u, TEAM_NAMES);
}

type Chain = { readonly f: Fixture; readonly o: string; readonly t: string; readonly u: string };

/** O holds only `held`. O's rule gives T `team.>`, and T's rule gives U `team.>`, and T and U are O's agents. */
function chain(held: string): Chain {
  const f = emptyFixture();
  const o = addPerson(f);
  standing(f, person(o), "read", { kind: "channel", pattern: held });
  const t = addAgent(f, o), u = addAgent(f, o);
  addRule(f, { who: agentId(t), action: "read", which: channelPattern("team.>"), effect: "may", author: person(o), authorOwner: o });
  addRule(f, { who: agentId(u), action: "read", which: channelPattern("team.>"), effect: "may", author: agent(t), authorOwner: o });
  return { f, o, t, u };
}

const GHOSTS = ["team.a.ghost", "team.a.ghost.deep", "team.b.ghost", "team.b.ghost.deep"];

function cell88b(ck: Ck): void {
  const c = chain("team.a.>");
  ck.eq("U holds team.a.> through T, who holds it through O", shape(rowsOf(c.f, c.u)), want({ patterns: ["team.a.>"] }));
  ck.eq("and so does T", shape(rowsOf(c.f, c.t)), want({ patterns: ["team.a.>"] }));
  agree(ck, "U", c.f, c.u, GHOSTS);
  agree(ck, "T", c.f, c.t, GHOSTS);
  ck.eq("U reads team.a.ghost and not team.b.ghost", decided(c.f, c.u, ["team.a.ghost", "team.b.ghost"]), [true, false]);

  const lost = chain("other.>");
  ck.eq("control: with O holding other.> and not team.a.>, U has no row", shape(rowsOf(lost.f, lost.u)), want({}));
  ck.eq("control: and neither has T", shape(rowsOf(lost.f, lost.t)), want({}));
  agree(ck, "control: U without team.a.>", lost.f, lost.u, GHOSTS);
  agree(ck, "control: T without team.a.>", lost.f, lost.t, GHOSTS);
  ck.eq("control: U reads neither", decided(lost.f, lost.u, ["team.a.ghost", "team.b.ghost"]), [false, false]);

  const forbidden = chain("team.a.>");
  byO(forbidden.f, forbidden.o, agentId(forbidden.t), channelId("team.a.ghost"), "may-not");
  ck.eq("control: a forbid on T at team.a.ghost gives T the deny", shape(rowsOf(forbidden.f, forbidden.t)), want({ patterns: ["team.a.>"], deny: ["team.a.ghost"] }));
  ck.eq("control: and U, whose author T is refused it, the same", shape(rowsOf(forbidden.f, forbidden.u)), want({ patterns: ["team.a.>"], deny: ["team.a.ghost"] }));
  agree(ck, "control: T under the forbid", forbidden.f, forbidden.t, GHOSTS);
  agree(ck, "control: U under the forbid", forbidden.f, forbidden.u, GHOSTS);
  ck.eq("control: U is refused team.a.ghost and reads below it", decided(forbidden.f, forbidden.u, ["team.a.ghost", "team.a.ghost.deep"]), [false, true]);
}

const MEETS = ["team.a.ghost", "x.a.ghost", "team.b.a.ghost", "team.a.ghost.deep", "team.a"];

/** O holds `held` and gives T `team.>`. */
function meeting(held: string): { f: Fixture; t: string } {
  const f = emptyFixture();
  const o = addPerson(f);
  standing(f, person(o), "read", { kind: "channel", pattern: held });
  const t = addAgent(f, o);
  addRule(f, { who: agentId(t), action: "read", which: channelPattern("team.>"), effect: "may", author: person(o), authorOwner: o });
  return { f, t };
}

function cell88c(ck: Ck): void {
  const m = meeting("*.a.>");
  ck.eq("O holds *.a.> and gives T team.>: T holds team.a.>, where the two meet", shape(rowsOf(m.f, m.t)), want({ patterns: ["team.a.>"] }));
  agree(ck, "T", m.f, m.t, MEETS);
  ck.eq("T reads team.a.ghost and below it, and not x.a.ghost, team.b.a.ghost or team.a", decided(m.f, m.t, MEETS), [true, false, false, true, false]);
  const other = meeting("other.>");
  ck.eq("control: with O holding other.> T has no row", shape(rowsOf(other.f, other.t)), want({}));
  agree(ck, "control: T without the meet", other.f, other.t, MEETS);
  ck.eq("control: T reads none of them", decided(other.f, other.t, MEETS), [false, false, false, false, false]);
}

const LIMIT_NAMES = ["work.zzz", "work.pay.zzz", "work.pay.ok.zzz"];

/** T holds work.> by U's rule, and O forbids U work.pay.>. When `inside`, a standing grant also gives T work.pay.ok.>. */
function limit(inside: boolean): { f: Fixture; o: string; t: string } {
  const { f, o, m } = world();
  const t = addAgent(f, m), u = addAgent(f, m);
  byO(f, o, agentId(u), channelPattern("work.>"), "may");
  addRule(f, { who: agentId(t), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(u), authorOwner: m, reach: "owner" });
  byO(f, o, agentId(u), channelPattern("work.pay.>"), "may-not");
  if (inside) standing(f, agent(t), "read", { kind: "channel", pattern: "work.pay.ok.>" });
  return { f, o, t };
}

function cell88d(ck: Ck): void {
  const l = limit(true);
  const { read, gaps } = partialOf(l.f, l.t);
  ck.eq("the compile is partial", compiled(l.f, l.t).kind, "partial");
  ck.eq("T holds work.pay.ok.> inside work.pay.>, which is refused inside work.>: the compile is partial and keeps the inner pattern", shape(read), want({ patterns: ["work.pay.ok.>"] }));
  ck.eq("it names the gap: work.> is dropped, with the deny work.pay.> and the allowed work.pay.ok.> inside", gaps, [{ action: "read", pattern: "work.>", deny: ["work.pay.>"], allowedInside: ["work.pay.ok.>"] }]);
  ck.eq("the named limit: the rows refuse work.zzz, which evaluateAccess allows, and agree on the others", splits(l.f, l.t, LIMIT_NAMES, read), ["work.zzz: rows deny, evaluateAccess allows"]);
  ck.eq("evaluateAccess allows work.zzz and the inner pattern and refuses work.pay.zzz", decided(l.f, l.t, LIMIT_NAMES), [true, false, true]);
  const without = limit(false);
  ck.eq("control: without the inner grant the compile is complete, with work.> and the deny work.pay.>", [compiled(without.f, without.t).kind, shape(rowsOf(without.f, without.t))], ["complete", want({ patterns: ["work.>"], deny: ["work.pay.>"] })]);
  agree(ck, "control: T without the inner grant", without.f, without.t, LIMIT_NAMES);
  ck.eq("control: evaluateAccess allows work.zzz and refuses the other two", decided(without.f, without.t, LIMIT_NAMES), [true, false, false]);
}

function cell88g(ck: Ck): void {
  const l = limit(true);
  addTag(l.f, channelObject("work.foo"), "kind:x", l.o);
  const { read: rows } = partialOf(l.f, l.t);
  ck.eq("the compile is partial", compiled(l.f, l.t).kind, "partial");
  ck.eq("evaluateAccess allows T the recorded name work.foo in the dropped part", decided(l.f, l.t, ["work.foo"]), [true]);
  ck.eq("T holds the literal work.foo beside work.pay.ok.>", shape(rows), want({ patterns: ["work.pay.ok.>"], literals: ["work.foo"] }));
  ck.ok("and no work.> row", ![...rows.exact, ...rows.literals, ...rows.patterns].includes("work.>"));
  ck.eq("the rows agree with evaluateAccess on work.foo", splits(l.f, l.t, ["work.foo"], rows), []);
  ck.eq("control: work.zzz, which no record names, has no row while evaluateAccess allows it", [splits(l.f, l.t, ["work.zzz"], rows), decided(l.f, l.t, ["work.zzz"])], [["work.zzz: rows deny, evaluateAccess allows"], [true]]);
}

const ATOM_NAMES = ["work.x", "work.a.b", "work.x.y.z"];

/** O holds work.> and gives T the `grants` by rules, and `forbids` reach T by rules of O. */
function atoms(grants: readonly string[], forbids: readonly string[]): { f: Fixture; t: string } {
  const f = emptyFixture();
  const o = addPerson(f);
  standing(f, person(o), "read", { kind: "channel", pattern: "work.>" });
  const t = addAgent(f, o);
  const rule = (which: string, effect: "may" | "may-not"): void =>
    addRule(f, { who: agentId(t), action: "read", which: channelPattern(which), effect, author: person(o), authorOwner: o });
  for (const pattern of grants) rule(pattern, "may");
  for (const pattern of forbids) rule(pattern, "may-not");
  return { f, t };
}

function cell88e(ck: Ck): void {
  const over = atoms(["work.*"], []);
  const overRows = rowsOf(over.f, over.t);
  ck.eq("T holds only work.*, and work.> is in the records: T gets work.* and not work.>", shape(overRows), want({ patterns: ["work.*"] }));
  agree(ck, "over-grant", over.f, over.t, ATOM_NAMES);
  ck.eq("T reads work.x and not work.a.b or work.x.y.z", decided(over.f, over.t, ATOM_NAMES), [true, false, false]);
  ck.eq("control: evaluateAccess answers alike at two names of work.>, which no narrower pattern holds, and the rows do not hold it", [decided(over.f, over.t, ["work.a.b", "work.q.r.s"]), overRows.patterns.includes("work.>")], [[false, false], false]);

  const under = atoms(["work.>"], ["work.*"]);
  ck.eq("T holds work.> and a work.* forbid reaches it: T gets work.> and the deny work.*", shape(rowsOf(under.f, under.t)), want({ patterns: ["work.>"], deny: ["work.*"] }));
  agree(ck, "under-grant", under.f, under.t, ATOM_NAMES);
  ck.eq("T reads work.a.b and work.x.y.z and not work.x", decided(under.f, under.t, ATOM_NAMES), [false, true, true]);

  const both = atoms(["work.*", "work.*.>"], []);
  ck.eq("control: with work.* and work.*.> both held, work.> has no name of its own and T gets both", shape(rowsOf(both.f, both.t)), want({ patterns: ["work.*", "work.*.>"] }));
  agree(ck, "control: both held", both.f, both.t, [...ATOM_NAMES, "work.a.b.c"]);
  ck.eq("control: T reads all of them", decided(both.f, both.t, [...ATOM_NAMES, "work.a.b.c"]), [true, true, true, true]);
}

const WORK: AccessTarget = { kind: "channel", pattern: "work.>" };

type Work = { readonly f: Fixture; readonly o: string; readonly t: string; readonly u: string; readonly c: string; readonly s: string };

/** U holds work.> by O's rule and gave it to T. T's child C and A's child S hold launch grants on work.>, and A holds work.> by a standing grant. */
function work(): Work {
  const { f, o, m } = world();
  const t = addAgent(f, m), u = addAgent(f, m), a = addAgent(f, m);
  const c = addAgent(f, m, [t]), s = addAgent(f, m, [a]);
  byO(f, o, agentId(u), channelPattern("work.>"), "may");
  addRule(f, { who: agentId(t), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(u), authorOwner: m, reach: "owner" });
  standing(f, agent(a), "read", WORK);
  launch(f, agent(c), "read", WORK);
  launch(f, agent(s), "read", WORK);
  addTag(f, channelObject("work.other"), "kind:x", o);
  return { f, o, t, u, c, s };
}

const WORK_NAMES = ["work.pay", "work.other", "work.ops", "work.zzz", "work.zzz.deep"];

function cell89(ck: Ck): void {
  const w = work();
  const cutU = cut(w.f, w.o, w.u, "work.pay");
  const cBefore = rowsOf(w.f, w.c), cAfter = rowsOf(cutU, w.c);
  ck.eq("C holds work.> through its spawner before the cut", shape(cBefore), want({ patterns: ["work.>"] }));
  ck.eq("a cut of U, outside C's chain, leaves C work.> with the deny work.pay", shape(cAfter), want({ patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("T keeps the pattern and gets the same deny", shape(rowsOf(cutU, w.t)), want({ patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("the lists of C and T after the cut are covered by those before", [covered(cBefore, cAfter), covered(rowsOf(w.f, w.t), rowsOf(cutU, w.t))], [true, true]);
  ck.eq("C reads work.pay and work.other before the cut", decided(w.f, w.c, ["work.pay", "work.other"]), [true, true]);
  ck.eq("C reads work.other and not work.pay after it", decided(cutU, w.c, ["work.pay", "work.other"]), [false, true]);
  ck.eq("control: S, whose spawner holds work.> by a standing grant, holds it before the cut", shape(rowsOf(w.f, w.s)), want({ patterns: ["work.>"] }));
  ck.eq("control: and after it", shape(rowsOf(cutU, w.s)), shape(rowsOf(w.f, w.s)));
  agree(ck, "C before the cut", w.f, w.c, WORK_NAMES);
  agree(ck, "C after the cut of U", cutU, w.c, WORK_NAMES);
  agree(ck, "T after the cut of U", cutU, w.t, WORK_NAMES);

  const cutT = cut(w.f, w.o, w.t, "work.pay");
  const cForbidden = rowsOf(cutT, w.c);
  ck.eq("a cut of T keeps the pattern for C, with T's forbid as C's own deny", shape(cForbidden), want({ patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("the rows agree with the evaluator on an unrecorded name and on the forbidden one", [["work.zzz", "work.pay"].map(name => rowAllows(cForbidden, name, false)), decided(cutT, w.c, ["work.zzz", "work.pay"])], [[true, false], [true, false]]);
  ck.ok("C's list after the cut on T is covered by the list before", covered(cBefore, cForbidden));
  ck.eq("T keeps its pattern and denies the name", shape(rowsOf(cutT, w.t)), want({ patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("control: S is unchanged by the cut on T", shape(rowsOf(cutT, w.s)), shape(rowsOf(w.f, w.s)));
  agree(ck, "C after the cut of T", cutT, w.c, WORK_NAMES);
  agree(ck, "T after the cut of T", cutT, w.t, WORK_NAMES);
}

function cell90(ck: Ck): void {
  const w = work();
  const cutU = cut(w.f, w.o, w.u, "work.pay");
  const cutS = cut(cutU, w.o, w.s, "work.ops");
  const held = want({ patterns: ["work.>"], deny: ["work.pay"] });
  ck.eq("T and C hold work.> and the deny work.pay before the cut of S", [shape(rowsOf(cutU, w.t)), shape(rowsOf(cutU, w.c))], [held, held]);
  ck.eq("a forbid naming a new exact channel changes no row of T or C", [shape(rowsOf(cutS, w.t)), shape(rowsOf(cutS, w.c))], [held, held]);
  ck.eq("S gets the deny for it", shape(rowsOf(cutS, w.s)), want({ patterns: ["work.>"], deny: ["work.ops"] }));
  ck.eq("the list of S after the cut is covered by the one before", covered(rowsOf(cutU, w.s), rowsOf(cutS, w.s)), true);
  ck.eq("the evaluator allows T and C the name and refuses S", [decided(cutS, w.t, ["work.ops"]), decided(cutS, w.c, ["work.ops"]), decided(cutS, w.s, ["work.ops"])], [[true], [true], [false]]);
  const allowed: Fixture = { ...cutS, rules: [...cutS.rules] };
  byO(allowed, w.o, agentId(w.t), channelId("work.ops"), "may");
  ck.eq("control: a rule allowing T the name gives T an exact row", shape(rowsOf(allowed, w.t)), want({ exact: ["work.ops"], patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("control: and leaves C, whose launch grant allows the name, as it was", shape(rowsOf(allowed, w.c)), held);
  agree(ck, "T after the cut of S", cutS, w.t, WORK_NAMES);
  agree(ck, "C after the cut of S", cutS, w.c, WORK_NAMES);
  agree(ck, "S after the cut of S", cutS, w.s, WORK_NAMES);
  agree(ck, "control: T with the rule allowing the name", allowed, w.t, WORK_NAMES);

  const { f, o, m } = world();
  const t = addAgent(f, m), u = addAgent(f, m), x = addAgent(f, m);
  byO(f, o, agentId(t), channelPattern("work.>"), "may");
  addRule(f, { who: agentId(u), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(t), authorOwner: m, reach: "owner" });
  byO(f, o, agentId(x), channelId("work.other"), "may");
  const cutT = cut(f, o, t, "work.ops");
  const second = ["work.other", "work.ops", "work.zzz", "work.zzz.deep"];
  ck.eq("control: before the cut U holds work.>", rowsOf(f, u).patterns, ["work.>"]);
  ck.eq("a cut of T on a name no other record names gives T the deny and keeps its pattern", shape(rowsOf(cutT, t)), want({ patterns: ["work.>"], deny: ["work.ops"] }));
  ck.eq("U, whose author is cut there, keeps the pattern with the same deny", shape(rowsOf(cutT, u)), want({ patterns: ["work.>"], deny: ["work.ops"] }));
  ck.eq("the lists of T and U after the cut are covered by those before", [covered(rowsOf(f, t), rowsOf(cutT, t)), covered(rowsOf(f, u), rowsOf(cutT, u))], [true, true]);
  ck.eq("U reads work.other and not work.ops", decided(cutT, u, ["work.other", "work.ops"]), [true, false]);
  agree(ck, "T after the cut of T", cutT, t, second);
  agree(ck, "U before the cut", f, u, second);
  agree(ck, "U after the cut of T", cutT, u, second);
}

function cell90b(ck: Ck): void {
  const w = work();
  const cutU = cut(w.f, w.o, w.u, "work.pay");
  const cutS = cut(cutU, w.o, w.s, "work.ops");
  const held = want({ patterns: ["work.>"], deny: ["work.pay"] });
  ck.eq("a forbid on S at work.ops leaves T and C their rows, which allow work.ops", [shape(rowsOf(cutS, w.t)), shape(rowsOf(cutS, w.c))], [held, held]);
  ck.eq("S gets the pattern and the deny", shape(rowsOf(cutS, w.s)), want({ patterns: ["work.>"], deny: ["work.ops"] }));
  ck.eq("evaluateAccess allows T and C work.ops and refuses S", [decided(cutS, w.t, ["work.ops"]), decided(cutS, w.c, ["work.ops"]), decided(cutS, w.s, ["work.ops"])], [[true], [true], [false]]);
  agree(ck, "T", cutS, w.t, WORK_NAMES);
  agree(ck, "C", cutS, w.c, WORK_NAMES);
  agree(ck, "S", cutS, w.s, WORK_NAMES);

  const cutT = cut(cutU, w.o, w.t, "work.ops");
  const both = want({ patterns: ["work.>"], deny: ["work.ops", "work.pay"] });
  ck.eq("control: a forbid that reaches T removes work.ops from T", shape(rowsOf(cutT, w.t)), both);
  ck.eq("control: and from its child C, through the chain", shape(rowsOf(cutT, w.c)), both);
  ck.eq("control: evaluateAccess refuses both", [decided(cutT, w.t, ["work.ops"]), decided(cutT, w.c, ["work.ops"])], [[false], [false]]);
  agree(ck, "control: T under the forbid", cutT, w.t, WORK_NAMES);
  agree(ck, "control: C under the forbid", cutT, w.c, WORK_NAMES);

  const cutC = cut(cutU, w.o, w.c, "work.ops");
  ck.eq("control: a forbid on C alone leaves T its rows", shape(rowsOf(cutC, w.t)), held);
  ck.eq("control: and gives C the deny", shape(rowsOf(cutC, w.c)), both);
  ck.eq("control: evaluateAccess allows T and refuses C", [decided(cutC, w.t, ["work.ops"]), decided(cutC, w.c, ["work.ops"])], [[true], [false]]);
  agree(ck, "control: T beside the forbid on C", cutC, w.t, WORK_NAMES);
  agree(ck, "control: C under the forbid on C", cutC, w.c, WORK_NAMES);
}

const PLUGIN_NAMES = ["general", "general.deep.x", "ext.linear.issues", "ext.linear.zzz"];

function cell90c(ck: Ck): void {
  const f = emptyFixture(true);
  const o = addPerson(f);
  standing(f, person(o), "read", { kind: "channel", pattern: ">" });
  standing(f, person(o), "read", { kind: "channel", pattern: "ext.linear.>" });
  const chat = addAgent(f, o), plugin = addAgent(f, o);
  addRule(f, { who: agentId(chat), action: "read", which: channelPattern(">"), effect: "may", author: person(o), authorOwner: o });
  addRule(f, { who: agentId(plugin), action: "read", which: channelPattern("ext.linear.>"), effect: "may", author: person(o), authorOwner: o });
  addTag(f, channelObject("ext.linear.issues"), "kind:x", o);
  ck.eq("a chat > row is the whole row of an agent that holds >", shape(rowsOf(f, chat)), want({ patterns: [">"] }));
  agree(ck, "the chat agent, with the plugin route on", f, chat, PLUGIN_NAMES);
  ck.eq("it reads the chat names and no plugin name", decided(f, chat, PLUGIN_NAMES), [true, true, false, false]);
  ck.ok("control: bare matching would call a plugin name allowed by >, so the rail rule is what the agreement uses", subjectMatches(">", "ext.linear.issues"));
  ck.eq("control: an agent that holds ext.linear.> gets that pattern", shape(rowsOf(f, plugin)), want({ patterns: ["ext.linear.>"] }));
  agree(ck, "control: the plugin agent", f, plugin, PLUGIN_NAMES);
  ck.eq("control: it reads the plugin names and no chat name", decided(f, plugin, PLUGIN_NAMES), [false, false, true, true]);
}

/** Gives the principal read on each of the patterns, as standing grants. */
function holdAll(f: Fixture, who: AccessPrincipal, patterns: readonly string[]): void {
  for (const pattern of patterns) standing(f, who, "read", { kind: "channel", pattern });
}

const numbered = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i}.>`);

type Many = { readonly f: Fixture; readonly a: string; readonly b: string; readonly b256: string; readonly c: string };

/** O holds 257 disjoint patterns and forbids its agent A the name p0.secret. B holds 257 other patterns and B256 holds 256, each by standing grants, and C holds two. A has no rule and no grant. */
function many(withBig: boolean): Many {
  const f = emptyFixture();
  const o = addPerson(f, true);
  holdAll(f, person(o), numbered("p", 257));
  const a = addAgent(f, o), b = addAgent(f, o), b256 = addAgent(f, o), c = addAgent(f, o);
  byO(f, o, agentId(a), channelId("p0.secret"), "may-not");
  if (withBig) {
    holdAll(f, agent(b), numbered("b", 257));
    holdAll(f, agent(b256), numbered("d", 256));
  }
  holdAll(f, agent(c), ["c0.>", "c1.>"]);
  return { f, a, b, b256, c };
}

function cell88f(ck: Ck): void {
  const m = many(true);
  ck.eq("A, whom O's 257 patterns do not reach, compiles complete", compiled(m.f, m.a).kind, "complete");
  ck.eq("and its read rows hold no allow row, only the deny of the name O forbids it", shape(rowsOf(m.f, m.a)), want({ deny: ["p0.secret"] }));
  agree(ck, "A, on the name O forbids it", m.f, m.a, ["p0.secret"]);
  agree(ck, "A, on a name O holds and A does not", m.f, m.a, ["p0.other"]);
  ck.eq("control: B, who holds 257 patterns, is over-limit with the limit", compiled(m.f, m.b), { kind: "over-limit", limit: 256 });
  const at = compiled(m.f, m.b256);
  ck.eq("control: B256, who holds 256, is complete", at.kind, "complete");
  ck.eq("and holds all 256", at.kind === "complete" ? at.rows.read.patterns.length : -1, 256);
  const alone = many(false);
  ck.eq("C, beside B's refusal, holds its two patterns", [compiled(m.f, m.c).kind, shape(rowsOf(m.f, m.c))], ["complete", want({ patterns: ["c0.>", "c1.>"] })]);
  ck.eq("control: and holds the same where B and B256 hold nothing", shape(rowsOf(alone.f, alone.c)), shape(rowsOf(m.f, m.c)));
}

/** n patterns, each with one token `a` at its own position and `*` at every other, so that every subset of them meets in a pattern of its own. */
const crossing = (n: number): string[] => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (j === i ? "a" : "*")).join("."));

/** How many patterns the closure of the agent's read patterns holds, or undefined when the closure is over the limit. */
function closureSize(f: Fixture, uid: string): number | undefined {
  const closure = relevantClosure(readRecords(readInput(accessInput(f, []))), agent(uid), "read");
  return closure.kind === "closure" ? closure.patterns.length : undefined;
}

function cell88h(ck: Ck): void {
  const f = emptyFixture();
  const o = addPerson(f);
  const small = addAgent(f, o), large = addAgent(f, o), none = addAgent(f, o);
  holdAll(f, agent(small), crossing(7));
  holdAll(f, agent(large), crossing(9));
  const three = addAgent(f, o);
  holdAll(f, agent(three), crossing(3));
  ck.eq("3 and 7 patterns that each fix one position have closures of 2^3-1 and 2^7-1 patterns", [closureSize(f, three), closureSize(f, small)], [2 ** 3 - 1, 2 ** 7 - 1]);
  ck.eq("9 of them would need 2^9-1 = 511 patterns, past the limit, and the closure stops with none", [closureSize(f, large), 2 ** 9 - 1 > 256], [undefined, true]);
  ck.eq("control: the agent holding 7 compiles complete with those 7 patterns", [compiled(f, small).kind, shape(rowsOf(f, small))], ["complete", want({ patterns: crossing(7).sort() })]);
  agree(ck, "control: the agent holding 7", f, small, ["a.x.x.x.x.x.x", "x.a.x.a.x.x.x", "a.a.a.a.a.a.a", "x.x.x.x.x.x.x", "a.x.x.x.x.x.x.x", "a.x"]);
  ck.eq("the agent holding 9 is over-limit with the limit", compiled(f, large), { kind: "over-limit", limit: 256 });
  ck.eq("an agent that holds none of them beside it compiles complete with no row", [compiled(f, none).kind, shape(rowsOf(f, none))], ["complete", want({})]);
}

/** T holds y.> by a standing grant and x.> by a rule whose author Q holds nothing, so that the evaluator grants T no x. name. */
function deadAuthor(extra: number): { f: Fixture; t: string } {
  const f = emptyFixture();
  const o = addPerson(f);
  const t = addAgent(f, o), q = addAgent(f, o);
  holdAll(f, agent(t), ["y.>", ...numbered("e", extra)]);
  addRule(f, { who: agentId(t), action: "read", which: channelPattern("x.>"), effect: "may", author: agent(q), authorOwner: o });
  return { f, t };
}

function cell88i(ck: Ck): void {
  const d = deadAuthor(0);
  ck.eq("T compiles complete with the row of y.> only: the rule of an author who holds nothing gives no allow row", [compiled(d.f, d.t).kind, shape(rowsOf(d.f, d.t))], ["complete", want({ patterns: ["y.>"] })]);
  agree(ck, "T, on a name under x.> and on one under y.>", d.f, d.t, ["x.a", "y.a"]);
  ck.eq("evaluateAccess refuses x.a and allows y.a", decided(d.f, d.t, ["x.a", "y.a"]), [false, true]);
  const full = deadAuthor(255), spare = deadAuthor(254);
  ck.eq("control: the pattern of that rule is in T's closure, so 256 grants and the rule make 257 patterns", compiled(full.f, full.t), { kind: "over-limit", limit: 256 });
  ck.eq("control: with one grant fewer the same rule is within the limit", compiled(spare.f, spare.t).kind, "complete");
}

const JOBS_INSTANCE = "ia1b2c3d4e5f6g7h8i9j0k1l2m3";

type CallWorld = {
  readonly f: Fixture;
  readonly records: Records;
  readonly query: AccessQuery & { readonly action: AccessCall };
  readonly instances: readonly AccessInstance[];
};

/** P is a member and A is P's agent. A holds the call "run" on P's endpoint at one instance by a standing grant, and optionally by P's may rule. The instance is registered or not, and P forbids A that call or not. */
function callWorld(options: { readonly registered: boolean; readonly mayRule: boolean; readonly forbid: boolean }): CallWorld {
  const f = emptyFixture();
  const p = addPerson(f), a = addAgent(f, p);
  const endpoint: readonly [name: string, owner: string] = ["acme.jobs", p];
  const action: AccessCall = { call: ["run"], endpoint, instanceId: JOBS_INSTANCE };
  const object: AccessObject = { kind: "endpoint", id: endpoint };
  standing(f, agent(a), action, { kind: "endpoint", id: endpoint });
  const written = (effect: "may" | "may-not"): void =>
    addRule(f, { who: agentId(a), action, which: { kind: "endpoint", id: endpoint }, effect, author: person(p), authorOwner: p });
  if (options.mayRule) written("may");
  if (options.forbid) written("may-not");
  const instances: AccessInstance[] = options.registered ? [{ endpoint, instanceId: JOBS_INSTANCE, commands: ["run"] }] : [];
  return { f, records: readRecords(readInput({ ...accessInput(f, []), instances })), query: { subject: agent(a), action, object }, instances };
}

/** What sourcesAt names for the world's query: each grant by its source and selector, each rule by its ID. */
function named(w: CallWorld): { readonly grants: unknown[]; readonly rules: string[] } {
  const { grants, rules } = sourcesAt(w.records, w.query.action, w.query.subject, w.query.object);
  return { grants: grants.map(({ source, which }) => ({ source, which })), rules: rules.map(rule => rule.id) };
}

/** The decision of evaluateAccess on the same records, without its echo of the query. */
function judged(w: CallWorld): { readonly allowed: boolean; readonly reason: string; readonly by: readonly unknown[] } {
  const [decision] = evaluateAccess({ ...accessInput(w.f, [w.query]), instances: w.instances });
  if (decision === undefined) throw new Error("no decision for the call query");
  return { allowed: decision.allowed, reason: decision.reason, by: decision.by };
}

const standingGrant = (w: CallWorld): unknown => ({ source: "standing", which: { kind: "endpoint", id: w.query.action.endpoint } });
const noSources = { grants: [], rules: [] };

function cell91(ck: Ck): void {
  const refused = callWorld({ registered: false, mayRule: false, forbid: false });
  ck.eq("the records of the refused read hold A's standing grant, no rule and no registered instance", { grants: refused.records.grants.length, rules: refused.records.rules.length, instances: refused.records.instances.length }, { grants: 1, rules: 0, instances: 0 });
  ck.eq("refused: for a call on an instance nobody registered, sourcesAt names no grant, which evaluateAccess does not honour", named(refused), noSources);
  ck.eq("refused: evaluateAccess refuses the same query as ungranted with no source", judged(refused), { allowed: false, reason: "ungranted", by: [] });
  const allowed = callWorld({ registered: true, mayRule: false, forbid: false });
  ck.eq("allowed: with the instance registered, sourcesAt names A's standing grant and no rule", named(allowed), { grants: [standingGrant(allowed)], rules: [] });
  ck.eq("allowed: evaluateAccess allows the same query as granted, by that grant", judged(allowed), { allowed: true, reason: "granted", by: [standingGrant(allowed)] });
}

function cell91b(ck: Ck): void {
  const refused = callWorld({ registered: true, mayRule: true, forbid: true });
  ck.eq("the records of the refused read hold A's standing grant, P's may rule and P's forbid", { grants: refused.records.grants.length, effects: refused.records.rules.map(rule => rule.effect) }, { grants: 1, effects: ["may", "may-not"] });
  ck.eq("refused: for a principal P's forbid reaches, sourcesAt names no grant and no rule, which evaluateAccess does not honour", named(refused), noSources);
  ck.eq("refused: evaluateAccess refuses the same query as forbidden, by the forbid", judged(refused), { allowed: false, reason: "forbidden", by: [refused.f.rules[1]?.id] });
  const allowed = callWorld({ registered: true, mayRule: true, forbid: false });
  const ruleId = allowed.f.rules[0]?.id;
  ck.eq("allowed: without the forbid, sourcesAt names A's standing grant and P's may rule", named(allowed), { grants: [standingGrant(allowed)], rules: [ruleId] });
  ck.eq("allowed: evaluateAccess allows the same query as granted, by the rule and then the grant", judged(allowed), { allowed: true, reason: "granted", by: [ruleId, standingGrant(allowed)] });
}

export async function compileCells(cell: Cell): Promise<void> {
  await cell("cell 88 a forbid keeps every widest sub-pattern that the author and the subject hold, and never widens a list", cell88);
  await cell("cell 88b a pattern that an author holds through a chain of rules reaches the subject", cell88b);
  await cell("cell 88c a pattern that two rules share reaches the subject", cell88c);
  await cell("cell 88d the named limit: an allowed region inside a refused one inside a held pattern drops the wider pattern", cell88d);
  await cell("cell 88g a recorded name in the dropped part keeps its literal row and an unrecorded one has none", cell88g);
  await cell("cell 88e a pattern is judged at a name of its own region and not at a name of a narrower pattern", cell88e);
  await cell("cell 88f a principal that nothing supplies compiles complete beside 257 stored patterns, and one that holds 257 is over-limit", cell88f);
  await cell("cell 88h n patterns that each fix one position have a closure of 2^n-1 patterns, and a principal they all matter to is over-limit", cell88h);
  await cell("cell 88i the pattern of a rule whose author holds nothing is in the closure and gives no allow row", cell88i);
  await cell("cell 89 a launch grant keeps its pattern while its spawner is forbidden and a forbid outside its chain is a deny", cell89);
  await cell("cell 90 a forbid on a new exact channel changes no row of the principals it does not reach", cell90);
  await cell("cell 90b a forbid on an unrelated principal changes no row of T and C, and a forbid that reaches T removes the name", cell90b);
  await cell("cell 90c with the plugin route on, a chat pattern covers no plugin channel", cell90c);
  await cell("cell 91 sourcesAt names no grant for a call on an instance nobody registered", cell91);
  await cell("cell 91b sourcesAt names no grant and no rule for a principal that a forbid reaches", cell91b);
}
