/**
 * Cells for the row compile under a forbid (SPEC 15.4): what a forbid on one principal does to the rows
 * of the principals its rules and launch grants reach. Each cell compiles the records before a forbid
 * and after it, and compares the two lists and the evaluator's decisions. Every cell carries its control
 * in the same run.
 *
 *  cell 88  a forbid on an author's sub-pattern keeps every widest sub-pattern both still hold, and a forbid never widens a list
 *  cell 89  a launch grant keeps its pattern while its spawner is forbidden, and loses it when its spawner loses the pattern
 *  cell 90  a forbid names no exact or literal allow row, and a forbid on an author still removes the pattern it supplies
 */
import { channelInAllow, patternCovers, subjectMatches } from "@cotal-ai/core";
import {
  accessInput, addAgent, addPerson, addRule, addTag, agent, agentId, agentObject, agentTags, channelId, channelObject, channelPattern, compileInput,
  emptyFixture, launch, person, personId, standing, type Fixture,
} from "./_access-lowering-fixture.js";
import { compileChannelRows, evaluateAccess, type AccessQuery, type AccessSelector, type AccessTarget, type ChannelRowSet } from "../src/access-evaluator.js";
import type { Ck } from "./_access-history-live.js";

type Cell = (name: string, body: (ck: Ck) => Promise<void> | void) => Promise<void>;

type Shape = { readonly exact: string[]; readonly literals: string[]; readonly patterns: string[]; readonly deny: string[] };

const shape = (rows: ChannelRowSet): Shape => ({ exact: [...rows.exact], literals: [...rows.literals], patterns: [...rows.patterns], deny: [...rows.deny] });
const want = (parts: Partial<Shape>): Shape => ({ exact: [], literals: [], patterns: [], deny: [], ...parts });

const rowsOf = (f: Fixture, uid: string): ChannelRowSet => compileChannelRows(compileInput(f), agent(uid)).read;

/** Every allow subject of `after` is inside one of `before`, and every deny of `before` stays. */
function covered(before: ChannelRowSet, after: ChannelRowSet): boolean {
  const named = [...before.exact, ...before.literals];
  const allowed = (name: string): boolean => named.includes(name) || channelInAllow(before.patterns, name);
  return [...after.exact, ...after.literals].every(allowed)
    && after.patterns.every(pattern => before.patterns.some(wide => patternCovers(wide, pattern)))
    && before.deny.every(denied => after.deny.includes(denied));
}

function rowAllows(rows: ChannelRowSet, name: string): boolean {
  const inRows = [...rows.exact, ...rows.literals].includes(name) || rows.patterns.some(pattern => subjectMatches(pattern, name));
  return inRows && !rows.deny.some(denied => subjectMatches(denied, name));
}

function decided(f: Fixture, uid: string, names: readonly string[]): boolean[] {
  const queries: AccessQuery[] = names.map(name => ({ subject: agent(uid), action: "read", object: channelObject(name) }));
  return evaluateAccess(accessInput(f, queries)).map(decision => decision.allowed);
}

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

function cell88(ck: Ck): void {
  const pair = team("pair");
  const before = rowsOf(pair.f, pair.u);
  const afterCut = cut(pair.f, pair.o, pair.t, "team.b.lead");
  const after = rowsOf(afterCut, pair.u);
  ck.eq("two widest sub-patterns: U carries both before the cut", shape(before), want({ patterns: ["team.a.>", "team.b.>"] }));
  ck.eq("after the cut on one of them U carries the other", shape(after), want({ patterns: ["team.a.>"] }));
  ck.ok("the lists after the cut are covered by those before", covered(before, after));
  ck.eq("U reads both leads before the cut", decided(pair.f, pair.u, LEADS), [true, true]);
  ck.eq("U reads one lead after the cut and the rows say the same", [decided(afterCut, pair.u, LEADS), LEADS.map(name => rowAllows(after, name))], [[true, false], [true, false]]);
  const outside = cut(pair.f, pair.o, pair.t, "team.c.x");
  ck.eq("control: a cut outside both leaves U's lists unchanged", shape(rowsOf(outside, pair.u)), shape(before));
  ck.eq("control: and U's decisions", decided(outside, pair.u, LEADS), [true, true]);

  const wide = team("wide");
  const wideBefore = rowsOf(wide.f, wide.u), wideAfter = rowsOf(cut(wide.f, wide.o, wide.t, "team.b.lead"), wide.u);
  ck.eq("T also holds team.>: U's list is team.> before the cut", shape(wideBefore), want({ patterns: ["team.>"] }));
  ck.eq("and team.a.> after it, in place of the wider row", shape(wideAfter), want({ patterns: ["team.a.>"] }));
  ck.ok("the narrower list is covered by the wider one", covered(wideBefore, wideAfter));
  ck.eq("U still reads team.a.lead and not team.b.lead", decided(cut(wide.f, wide.o, wide.t, "team.b.lead"), wide.u, LEADS), [true, false]);

  const tagged = team("tagged");
  const taggedBefore = rowsOf(tagged.f, tagged.u);
  ck.eq("W holds only team.a.>: U holds only team.a.> although T holds team.>", shape(taggedBefore), want({ patterns: ["team.a.>"] }));
  ck.eq("the cut leaves U's lists unchanged", shape(rowsOf(cut(tagged.f, tagged.o, tagged.t, "team.b.lead"), tagged.u)), shape(taggedBefore));
  ck.eq("U reads team.a.lead and not team.b.lead before the cut", decided(tagged.f, tagged.u, LEADS), [true, false]);
  ck.eq("and after it", decided(cut(tagged.f, tagged.o, tagged.t, "team.b.lead"), tagged.u, LEADS), [true, false]);
  const whole = team("tagged", true);
  const wholeBefore = rowsOf(whole.f, whole.u), wholeAfter = rowsOf(cut(whole.f, whole.o, whole.t, "team.b.lead"), whole.u);
  ck.eq("control: W also holds team.>: U's list is team.> before the cut", shape(wholeBefore), want({ patterns: ["team.>"] }));
  ck.eq("control: and team.a.> after it", shape(wholeAfter), want({ patterns: ["team.a.>"] }));
  ck.ok("control: the narrower list is covered by the wider one", covered(wholeBefore, wholeAfter));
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

function cell89(ck: Ck): void {
  const w = work();
  const cutU = cut(w.f, w.o, w.u, "work.pay");
  const cBefore = rowsOf(w.f, w.c), cAfter = rowsOf(cutU, w.c);
  ck.eq("C holds work.> through its spawner before the cut", shape(cBefore), want({ patterns: ["work.>"] }));
  ck.eq("a cut of U, outside C's chain, takes the pattern and leaves C work.other as a literal, with no deny", shape(cAfter), want({ literals: ["work.other"] }));
  ck.eq("T loses the pattern and keeps work.other as a literal", shape(rowsOf(cutU, w.t)), want({ literals: ["work.other"] }));
  ck.eq("the lists of C and T after the cut are covered by those before", [covered(cBefore, cAfter), covered(rowsOf(w.f, w.t), rowsOf(cutU, w.t))], [true, true]);
  ck.eq("C reads work.pay and work.other before the cut", decided(w.f, w.c, ["work.pay", "work.other"]), [true, true]);
  ck.eq("C reads work.other and not work.pay after it", decided(cutU, w.c, ["work.pay", "work.other"]), [false, true]);
  ck.eq("control: S, whose spawner holds work.> by a standing grant, holds it before the cut", shape(rowsOf(w.f, w.s)), want({ patterns: ["work.>"] }));
  ck.eq("control: and after it", shape(rowsOf(cutU, w.s)), shape(rowsOf(w.f, w.s)));

  const cutT = cut(w.f, w.o, w.t, "work.pay");
  const cForbidden = rowsOf(cutT, w.c);
  ck.eq("a cut of T keeps the pattern for C, with T's forbid as C's own deny", shape(cForbidden), want({ patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("the rows agree with the evaluator on an unrecorded name and on the forbidden one", [["work.zzz", "work.pay"].map(name => rowAllows(cForbidden, name)), decided(cutT, w.c, ["work.zzz", "work.pay"])], [[true, false], [true, false]]);
  ck.ok("C's list after the cut on T is covered by the list before", covered(cBefore, cForbidden));
  ck.eq("T keeps its pattern and denies the name", shape(rowsOf(cutT, w.t)), want({ patterns: ["work.>"], deny: ["work.pay"] }));
  ck.eq("control: S is unchanged by the cut on T", shape(rowsOf(cutT, w.s)), shape(rowsOf(w.f, w.s)));
}

function cell90(ck: Ck): void {
  const w = work();
  const cutU = cut(w.f, w.o, w.u, "work.pay");
  const cutS = cut(cutU, w.o, w.s, "work.ops");
  ck.eq("T and C hold work.other as a literal and no pattern before the cut", [shape(rowsOf(cutU, w.t)), shape(rowsOf(cutU, w.c))], [want({ literals: ["work.other"] }), want({ literals: ["work.other"] })]);
  ck.eq("a forbid naming a new exact channel gives T and C no row for it", [shape(rowsOf(cutS, w.t)), shape(rowsOf(cutS, w.c))], [shape(rowsOf(cutU, w.t)), shape(rowsOf(cutU, w.c))]);
  ck.eq("S still gets the deny for it", shape(rowsOf(cutS, w.s)), want({ patterns: ["work.>"], deny: ["work.ops"] }));
  ck.eq("the lists of T, C and S after the cut are covered by those before", [w.t, w.c, w.s].map(uid => covered(rowsOf(cutU, uid), rowsOf(cutS, uid))), [true, true, true]);
  ck.eq("the evaluator still allows T the name, so only an allowing record gives the row", decided(cutS, w.t, ["work.ops"]), [true]);
  const allowed: Fixture = { ...cutS, rules: [...cutS.rules] };
  byO(allowed, w.o, agentId(w.t), channelId("work.ops"), "may");
  ck.eq("control: a rule allowing T the name gives T an exact row", [rowsOf(allowed, w.t).exact, rowsOf(allowed, w.t).literals], [["work.ops"], ["work.other"]]);
  ck.eq("control: and C, whose launch grant allows the name, a literal row", rowsOf(allowed, w.c).literals, ["work.ops", "work.other"]);

  const { f, o, m } = world();
  const t = addAgent(f, m), u = addAgent(f, m), x = addAgent(f, m);
  byO(f, o, agentId(t), channelPattern("work.>"), "may");
  addRule(f, { who: agentId(u), action: "read", which: channelPattern("work.>"), effect: "may", author: agent(t), authorOwner: m, reach: "owner" });
  byO(f, o, agentId(x), channelId("work.other"), "may");
  const cutT = cut(f, o, t, "work.ops");
  ck.eq("control: before the cut U holds work.>", rowsOf(f, u).patterns, ["work.>"]);
  ck.eq("a cut of T on a name no other record names gives T the deny and keeps its pattern", shape(rowsOf(cutT, t)), want({ patterns: ["work.>"], deny: ["work.ops"] }));
  ck.eq("U loses work.> and keeps the recorded name as a literal, with no deny", shape(rowsOf(cutT, u)), want({ literals: ["work.other"] }));
  ck.eq("the lists of T and U after the cut are covered by those before", [covered(rowsOf(f, t), rowsOf(cutT, t)), covered(rowsOf(f, u), rowsOf(cutT, u))], [true, true]);
  ck.eq("U reads work.other and not work.ops", decided(cutT, u, ["work.other", "work.ops"]), [true, false]);
}

export async function compileCells(cell: Cell): Promise<void> {
  await cell("cell 88 a forbid keeps every widest sub-pattern that the author and the subject hold, and never widens a list", cell88);
  await cell("cell 89 a launch grant keeps its pattern while its spawner is forbidden and loses it when the spawner loses the pattern", cell89);
  await cell("cell 90 a forbid names no exact or literal allow row, and a forbid on an author removes the pattern it supplies", cell90);
}
