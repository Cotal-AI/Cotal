/**
 * Literal row placement and the byte budget (SPEC 15.4). Each cell measures real encoded credentials,
 * the `chathist_` reader name included, and asserts exact rows or bytes.
 *
 *  B1  group order and lexical order
 *  B2  read-run stability: a new grant or channel appearance displaces no read row, and a reissue with no change compiles the same set
 *  B3  whole-name placement
 *  B4  exactly at the bound fits and one byte over does not
 *  B5  forbid and post refusals at write time leave the store unchanged
 *  B6  a read grant past the budget is stored and names the uncompiled channels
 *  B7  no issuance record is written when the gate fails
 *
 * Run: pnpm smoke:access-placement   (no broker)
 */
import assert from "node:assert/strict";
import { HISTORY_READERS, MAX_MINTED_JWT_BYTES } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { ChannelRows } from "../src/access-evaluator.js";
import { placeLiteralRows, type PlacedLists, type Placement, type PlacementAccepted, type PlacementInput } from "../src/access-placement.js";
import { boundAt, bytesOf, encodedBytes, readRowsOf, rowsOf } from "./_access-placement-fixture.js";

const { check, finish } = createSuite();
const firstLine = (error: unknown): string => (error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error));

type Ck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };

async function cell(name: string, body: (ck: Ck) => Promise<void>): Promise<void> {
  let checked = 0;
  const ck: Ck = {
    eq(label, actual, expected) { checked++; assert.deepStrictEqual(actual, expected, label); },
    ok(label, condition) { checked++; assert.ok(condition, label); },
  };
  try {
    await body(ck);
    check(`${name}: ${checked} assertions`, true);
  } catch (error) {
    check(`${name}: failed after ${checked} assertions: ${firstLine(error)}`, false);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** A frozen input, so a placement that edits what it was given throws. */
function input(rest: Pick<PlacementInput, "rows" | "checks"> & Partial<PlacementInput>): PlacementInput {
  return deepFreeze({ previousRead: [], existingChannels: [], protectedRead: [], ...rest });
}

type Accepted = PlacementAccepted;
type Refused = Extract<Placement, { kind: "refuse" }>;

function accepted(placement: Placement): Accepted {
  if (placement.kind !== "accept") throw new Error(`expected accept, got ${JSON.stringify(placement)}`);
  return placement;
}

function refused(placement: Placement): Refused {
  if (placement.kind !== "refuse") throw new Error(`expected refuse, got accept with ${placement.notCompiled.length} uncompiled`);
  return placement;
}

const GATE = 65_024;
const loose = [boundAt("gate", GATE)];
const names = (prefix: string, count: number, from = 1): string[] => Array.from({ length: count }, (_, i) => `${prefix}${from + i}`);

// ---- B1 ----------------------------------------------------------------------------------------

await cell("B1 group order and lexical order", async ck => {
  const rows: ChannelRows = {
    read: { exact: ["general"], literals: ["z.new2", "m.kept2", "a.new1", "y.nochan", "m.kept1", "b.nochan"], patterns: ["work.>"], deny: ["zz.deny", "aa.deny", "secret.>", "mm.pd"] },
    post: { exact: ["post.exact"], literals: ["post.z", "post.a"], patterns: ["ops.>"], deny: ["pd.b", "mm.pd"] },
    eventActors: ["w1", "w2"],
  };
  const sharedInput = { rows, previousRead: ["m.kept2", "general", "m.kept1", "gone.old"], existingChannels: ["a.new1", "z.new2", "m.kept1"] };
  const full = accepted(await placeLiteralRows(input({ ...sharedInput, checks: loose })));
  const expected: PlacedLists = {
    denySubscribe: ["secret.>", "aa.deny", "mm.pd", "zz.deny"], denyPublish: ["mm.pd", "pd.b"],
    allowSubscribe: ["general"], literalSubscribe: ["work.>", "m.kept1", "m.kept2", "a.new1", "z.new2", "b.nochan", "y.nochan"],
    allowPublish: ["post.exact"], literalPublish: ["ops.>", "post.a", "post.z"], eventActors: ["w1", "w2"],
  };
  ck.eq("deny, then post, then read in three runs, each in lexical order", full.placed, {
    deny: ["aa.deny", "mm.pd", "mm.pd", "pd.b", "zz.deny"], post: ["post.a", "post.exact", "post.z"],
    read: ["general", "m.kept1", "m.kept2", "a.new1", "z.new2", "b.nochan", "y.nochan"],
  });
  const both = full.placed.deny.indexOf("mm.pd");
  ck.eq("a name denied for both read and post is placed once for each row kind", full.placed.deny.filter(name => name === "mm.pd").length, 2);
  ck.eq("and the two are side by side, with no post or read name between them", full.placed.deny.lastIndexOf("mm.pd"), both + 1);
  ck.eq("every pattern row comes before the names of its list, and each list keeps the placed order", full.lists, expected);
  ck.eq("nothing is left uncompiled", full.notCompiled, []);
  const size = await encodedBytes(expected);
  ck.eq("the measured bytes are those of the credential signed from the expected lists", full.bytes, [size]);
  ck.ok("and fit the gate", size <= GATE);
  const tight = await bytesOf({ ...expected, allowSubscribe: ["general"], literalSubscribe: ["work.>", "m.kept1"] });
  const cut = accepted(await placeLiteralRows(input({ ...sharedInput, checks: [boundAt("gate", tight)] })));
  ck.eq("under pressure every deny and post name is placed and the read group is cut", [cut.placed.deny, cut.placed.post], [full.placed.deny, full.placed.post]);
  ck.eq("the kept run is cut last: two of its three names stay", cut.placed.read, ["general", "m.kept1"]);
  ck.eq("the rest are named in placement order", cut.notCompiled, ["m.kept2", "a.new1", "z.new2", "b.nochan", "y.nochan"]);
  console.log(`    B1 checked ${full.placed.deny.length} deny entries, ${full.placed.post.length} post and ${full.placed.read.length} read names, ${size} bytes`);
});

// ---- B2 ----------------------------------------------------------------------------------------

await cell("B2 read-run stability", async ck => {
  const three = ["a.one", "b.two", "c.three"];
  const checks = [boundAt("gate", await bytesOf({ literalSubscribe: three }))];
  const first = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: three }), existingChannels: three, checks })));
  ck.eq("the first mint places the three names", first.placed.read, three);
  const grant = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: ["0.new", ...three] }), previousRead: first.placed.read, existingChannels: ["0.new", ...three], checks })));
  ck.eq("a new grant with a channel displaces no compiled read row", [grant.placed.read, grant.notCompiled], [three, ["0.new"]]);
  ck.eq("and the lists are the first mint's", grant.lists, first.lists);
  const control = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: ["0.new", ...three] }), existingChannels: ["0.new", ...three], checks })));
  ck.eq("control: with no previous rows the same grant takes the first place", control.placed.read, ["0.new", "a.one", "b.two"]);

  const late = ["w.fresh", "x.later"];
  const one = [boundAt("gate", await bytesOf({ literalSubscribe: ["x.later"] }))];
  const kept = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: late }), previousRead: ["x.later"], existingChannels: ["w.fresh"], checks: one })));
  ck.eq("a channel that appears displaces no compiled read row", [kept.placed.read, kept.notCompiled], [["x.later"], ["w.fresh"]]);
  const fresh = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: late }), existingChannels: ["w.fresh"], checks: one })));
  ck.eq("control: with no previous rows the name that has a channel comes first", [fresh.placed.read, fresh.notCompiled], [["w.fresh"], ["x.later"]]);

  const five = names("n.a", 5);
  const pressure = [boundAt("gate", await bytesOf({ literalSubscribe: five.slice(0, 3) }))];
  const base = { rows: rowsOf({ literals: five }), checks: pressure };
  const mint = accepted(await placeLiteralRows(input({ ...base, existingChannels: five.slice(0, 3) })));
  ck.eq("a mint under pressure places the first three and names the rest", [mint.placed.read, mint.notCompiled], [five.slice(0, 3), five.slice(3)]);
  const again = accepted(await placeLiteralRows(input({ ...base, previousRead: mint.placed.read, existingChannels: five.slice(0, 3) })));
  ck.eq("a reissue with no change compiles the same result", again, mint);
  const appeared = accepted(await placeLiteralRows(input({ ...base, previousRead: mint.placed.read, existingChannels: five })));
  ck.eq("a reissue after the other channels appear compiles the same set", [appeared.placed, appeared.lists], [mint.placed, mint.lists]);
  const grown = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: ["n.a0", ...five] }), checks: pressure, previousRead: mint.placed.read, existingChannels: ["n.a0", ...five] })));
  ck.eq("a new grant after that places the same three", [grown.placed.read, grown.notCompiled], [five.slice(0, 3), ["n.a0", "n.a4", "n.a5"]]);
  const lost = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: five.slice(1) }), checks: pressure, previousRead: mint.placed.read, existingChannels: five })));
  ck.eq("a name no longer authorized is not carried; the room goes to the next name", lost.placed.read, five.slice(1, 4));
  console.log(`    B2 checked ${five.length} names under a three-name bound over 10 placements`);
});

// ---- B3 ----------------------------------------------------------------------------------------

await cell("B3 whole-name placement", async ck => {
  const event = "events.alice.bot", payload = { owner: "alice", actor: "bot" };
  const whole = { live: true, history: true, evpSubscribe: true, evpCreates: HISTORY_READERS };
  const none = { live: false, history: false, evpSubscribe: false, evpCreates: 0 };
  const full = await bytesOf({ allowSubscribe: [event] });
  const exact = rowsOf({ exact: [event] });
  const fits = accepted(await placeLiteralRows(input({ rows: exact, existingChannels: [event], checks: [boundAt("gate", full)] })));
  ck.eq("an exact event name at its full cost is placed with its live row, history create and payload rows", [fits.notCompiled, readRowsOf(fits.lists, event, payload)], [[], whole]);
  const half = await bytesOf({ literalSubscribe: [event] });
  ck.ok("without its payload rows the name would have fit the bound below", half <= full - 1);
  const over = accepted(await placeLiteralRows(input({ rows: exact, existingChannels: [event], checks: [boundAt("gate", full - 1)] })));
  ck.eq("one byte short of the full cost, none of its rows is placed", [over.notCompiled, readRowsOf(over.lists, event, payload)], [[event], none]);
  ck.eq("and no list names it", [over.lists.allowSubscribe, over.lists.literalSubscribe], [[], []]);

  const literal = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: [event] }), existingChannels: [event], checks: [boundAt("gate", half)] })));
  ck.eq("the same name from a tag, same or pattern has its live row and history create only", [literal.notCompiled, readRowsOf(literal.lists, event, payload)], [[], { live: true, history: true, evpSubscribe: false, evpCreates: 0 }]);

  const two = ["events.alice.bot", "events.alice.zed"];
  const second = accepted(await placeLiteralRows(input({ rows: rowsOf({ exact: two }), existingChannels: two, checks: [boundAt("gate", (await bytesOf({ allowSubscribe: two })) - 1)] })));
  ck.eq("of two exact names the first is whole and the second has no row at all", [readRowsOf(second.lists, two[0] ?? "", payload), readRowsOf(second.lists, two[1] ?? "", { owner: "alice", actor: "zed" }), second.notCompiled], [whole, none, [two[1]]]);

  const post = await bytesOf({ allowPublish: ["chat.out"] });
  const placedPost = accepted(await placeLiteralRows(input({ rows: rowsOf({}, { exact: ["chat.out"] }), checks: [boundAt("gate", post)] })));
  ck.eq("a post name at its exact cost is placed", [placedPost.placed.post, placedPost.lists.allowPublish, placedPost.bytes], [["chat.out"], ["chat.out"], [post]]);
  console.log(`    B3 checked 5 placements: the whole exact name costs ${full - (await bytesOf({}))} bytes, its live row and history create ${half - (await bytesOf({}))}`);
});

// ---- B4 ----------------------------------------------------------------------------------------

async function fitting(literalSubscribe: readonly string[], bound: number): Promise<number> {
  let k = 0;
  while (k < literalSubscribe.length && (await bytesOf({ literalSubscribe: literalSubscribe.slice(0, k + 1) })) <= bound) k++;
  return k;
}

await cell("B4 exactly at the bound fits and one byte over does not", async ck => {
  const all = Array.from({ length: 12 }, (_, i) => `r${"x".repeat(i)}${i}`).sort();
  const rows = rowsOf({ literals: all });
  const place = async (bound: number): Promise<Accepted> => accepted(await placeLiteralRows(input({ rows, existingChannels: all, checks: [boundAt("gate", bound)] })));
  const exactly = await bytesOf({ literalSubscribe: all.slice(0, 5) });
  const at = await place(exactly);
  ck.eq("a credential of exactly the bound fits", [at.placed.read, at.bytes], [all.slice(0, 5), [exactly]]);
  const short = await place(exactly - 1);
  ck.eq("one byte under it, the fifth name does not", short.placed.read, all.slice(0, 4));
  ck.ok("and the bytes placed are under the bound", (short.bytes[0] ?? exactly) <= exactly - 1);
  for (const bound of [exactly, exactly - 1, exactly + 1, (await bytesOf({ literalSubscribe: all.slice(0, 9) })) + 3]) {
    const k = await fitting(all, bound);
    const placed = await place(bound);
    ck.eq(`bound ${bound}: the fit point equals a linear scan's (${k})`, placed.placed.read.length, k);
    ck.ok(`bound ${bound}: ${k} names fit`, (await bytesOf({ literalSubscribe: all.slice(0, k) })) <= bound);
    ck.ok(`bound ${bound}: ${k + 1} names do not`, k === all.length || (await bytesOf({ literalSubscribe: all.slice(0, k + 1) })) > bound);
  }

  ck.eq("the CONNECT bound at this revision is the gate", MAX_MINTED_JWT_BYTES, GATE);
  const many = Array.from({ length: 400 }, (_, i) => `ch.${String(i).padStart(3, "0")}.${"q".repeat(40)}`);
  const gate = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: many }), existingChannels: many, checks: loose })));
  const k = gate.placed.read.length;
  ck.ok("at the real gate some but not all of 400 names are placed", k > 0 && k < many.length);
  ck.ok("the placed credential is within 65,024 bytes", (gate.bytes[0] ?? GATE + 1) <= GATE);
  ck.ok("and the next name would put it over", (await bytesOf({ literalSubscribe: many.slice(0, k + 1) })) > GATE);

  const seal = 1_000;
  const sealed = (bound: number) => boundAt("sealed response", bound, async lists => (await encodedBytes(lists)) + seal);
  const both = accepted(await placeLiteralRows(input({ rows, existingChannels: all, checks: [boundAt("gate", GATE), sealed(exactly + seal)] })));
  ck.eq("with two bounds, the smaller decides and every measure is reported", [both.placed.read, both.bytes], [all.slice(0, 5), [exactly, exactly + seal]]);
  const one = accepted(await placeLiteralRows(input({ rows, existingChannels: all, checks: [boundAt("gate", GATE), sealed(exactly + seal - 1)] })));
  ck.eq("one byte under the sealed bound drops the fifth name", one.placed.read, all.slice(0, 4));
  const gateTight = accepted(await placeLiteralRows(input({ rows, existingChannels: all, checks: [boundAt("gate", exactly - 1), sealed(GATE)] })));
  ck.eq("and a tight gate decides when the sealed bound is loose", gateTight.placed.read, all.slice(0, 4));
  console.log(`    B4 checked 4 bounds against a linear scan, the real gate with 400 names (${k} placed), and 3 two-bound placements`);
});

// ---- B5 ----------------------------------------------------------------------------------------

await cell("B5 forbid and post refusals at write time leave the store unchanged", async ck => {
  const nothing = (placement: Placement, reason: Refused["reason"], blocked: readonly string[]): void => {
    const refusal = refused(placement);
    ck.eq(`refused as ${reason}, naming ${JSON.stringify(blocked)}`, [refusal.reason, refusal.names], [reason, blocked]);
    ck.ok(`${reason}: the outcome carries no lists to store`, !("lists" in refusal) && !("placed" in refusal));
  };
  const deny = ["d1.x", "d2.x", "d3.x"];
  nothing(await placeLiteralRows(input({ rows: rowsOf({ deny }), checks: [boundAt("gate", await bytesOf({ denySubscribe: deny.slice(0, 2) }))] })), "forbid-does-not-fit", ["d3.x"]);
  const pdeny = ["p1.x", "p2.x"];
  nothing(await placeLiteralRows(input({ rows: rowsOf({}, { deny: pdeny }), checks: [boundAt("gate", await bytesOf({ denyPublish: ["p1.x"] }))] })), "forbid-does-not-fit", ["p2.x"]);
  const post = ["q1.x", "q2.x", "q3.x"];
  nothing(await placeLiteralRows(input({ rows: rowsOf({ deny: ["d1.x"] }, { literals: post }), checks: [boundAt("gate", await bytesOf({ denySubscribe: ["d1.x"], literalPublish: post.slice(0, 2) }))] })), "post-does-not-fit", ["q3.x"]);
  nothing(await placeLiteralRows(input({ rows: rowsOf({}), checks: [boundAt("gate", (await bytesOf({})) - 1)] })), "base-does-not-fit", []);

  const reads = ["r1.x", "r2.x", "r3.x"];
  const bound = await bytesOf({ literalSubscribe: reads });
  const held = { previousRead: reads, existingChannels: reads, protectedRead: reads, checks: [boundAt("gate", bound)] };
  ck.ok("premise: a new forbid leaves room for two of the three reads", (await bytesOf({ denySubscribe: ["d1.x"], literalSubscribe: reads.slice(0, 2) })) <= bound);
  nothing(await placeLiteralRows(input({ ...held, rows: rowsOf({ literals: reads, deny: ["d1.x"] }) })), "pushes-out-protected-read", ["r3.x"]);
  ck.ok("premise: a new post grant leaves room for two of the three reads", (await bytesOf({ literalPublish: ["q1.x"], literalSubscribe: reads.slice(0, 2) })) <= bound);
  nothing(await placeLiteralRows(input({ ...held, rows: rowsOf({ literals: reads }, { literals: ["q1.x"] }) })), "pushes-out-protected-read", ["r3.x"]);

  const open = accepted(await placeLiteralRows(input({ ...held, protectedRead: [], rows: rowsOf({ literals: reads, deny: ["d1.x"] }) })));
  ck.eq("control: rows that are not protected take the room left, and the forbid is placed", [open.placed.deny, open.placed.read, open.notCompiled], [["d1.x"], reads.slice(0, 2), ["r3.x"]]);
  const fresh = accepted(await placeLiteralRows(input({ ...held, previousRead: reads.slice(0, 2), rows: rowsOf({ literals: reads, deny: ["d1.x"] }) })));
  ck.eq("control: a protected name that was never compiled is not pushed out", [fresh.placed.read, fresh.notCompiled], [reads.slice(0, 2), ["r3.x"]]);
  console.log("    B5 checked 6 refusals (a read forbid, a post forbid, a post grant, the base rows, and a forbid and a post grant against a protected read) and 2 controls, each on a frozen input");
});

// ---- B6 ----------------------------------------------------------------------------------------

await cell("B6 a read grant past the budget is stored and names the uncompiled channels", async ck => {
  const read = ["c1.x", "c2.x", "c3.x", "c4.x", "c5.x", "c6.x"];
  const bound = await bytesOf({ denySubscribe: ["d1.x"], literalPublish: ["p1.x"], literalSubscribe: read.slice(0, 3) });
  const past = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: read, deny: ["d1.x"] }, { literals: ["p1.x"] }), existingChannels: read, checks: [boundAt("gate", bound)] })));
  ck.eq("the grant is stored: the first three names are compiled and the deny and post names all are", [past.placed.deny, past.placed.post, past.placed.read], [["d1.x"], ["p1.x"], read.slice(0, 3)]);
  ck.eq("the reply names the channels that were not compiled", past.notCompiled, read.slice(3));
  ck.ok("and no list carries them", !read.slice(3).some(name => past.lists.literalSubscribe.includes(name)));

  const smaller = ["a.s", "b.s", "c.s", "d.longerlonger.name.that.costs.more", "e.s"];
  const room = await bytesOf({ literalSubscribe: ["a.s", "b.s", "c.s", "e.s"] });
  ck.ok("premise: the long name does not fit the room, and the short name after it would", (await bytesOf({ literalSubscribe: ["a.s", "b.s", "c.s", "d.longerlonger.name.that.costs.more"] })) > room);
  const stop = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: smaller }), existingChannels: smaller, checks: [boundAt("gate", room)] })));
  ck.eq("placement stops at the first name that does not fit; a smaller later name stays uncompiled", [stop.placed.read, stop.notCompiled], [["a.s", "b.s", "c.s"], ["d.longerlonger.name.that.costs.more", "e.s"]]);

  const mixed = rowsOf({ literals: ["a.nochan", "b.chan", "c.chan"] });
  const order = accepted(await placeLiteralRows(input({ rows: mixed, existingChannels: ["b.chan", "c.chan"], checks: [boundAt("gate", await bytesOf({ literalSubscribe: ["b.chan"] }))] })));
  ck.eq("the uncompiled names come in placement order across the runs", [order.placed.read, order.notCompiled], [["b.chan"], ["c.chan", "a.nochan"]]);
  const event = "events.alice.bot";
  const exact = accepted(await placeLiteralRows(input({ rows: rowsOf({ exact: [event], literals: ["z.x"] }), existingChannels: [event, "z.x"], checks: [boundAt("gate", await bytesOf({ allowSubscribe: [event] }) - 1)] })));
  ck.eq("an exact event name that does not fit is named and carries no payload row", [exact.notCompiled, readRowsOf(exact.lists, event, { owner: "alice", actor: "bot" }).evpCreates], [[event, "z.x"], 0]);
  console.log(`    B6 checked 4 placements, ${past.notCompiled.length} names uncompiled in the first`);
});

// ---- B7 ----------------------------------------------------------------------------------------

await cell("B7 no issuance record is written when the gate fails", async ck => {
  const events: string[] = [];
  const records: Accepted[] = [];
  const record = async (placement: Accepted): Promise<void> => { events.push("record"); records.push(placement); };
  const measured = (label: string, measure: (lists: PlacedLists) => Promise<number>) => boundAt(label, GATE, async lists => { events.push(`measure ${label}`); return measure(lists); });
  const deny = ["d1.x", "d2.x"];
  const bound = await bytesOf({ denySubscribe: deny.slice(0, 1) });

  const refusal = refused(await placeLiteralRows(input({ rows: rowsOf({ deny }), checks: [boundAt("gate", bound)], record })));
  ck.eq("a forbid that does not fit writes no record", [refusal.reason, records.length, events.includes("record")], ["forbid-does-not-fit", 0, false]);

  const secondTight = await placeLiteralRows(input({ rows: rowsOf({ literals: ["r1.x"] }), checks: [boundAt("gate", GATE), { label: "sealed response", max: (await bytesOf({})) - 1, measure: encodedBytes }], record }));
  ck.eq("a second bound that does not fit writes no record either", [refused(secondTight).reason, records.length], ["base-does-not-fit", 0]);

  const failure = new Error("measure failed");
  const thrown = await placeLiteralRows(input({ rows: rowsOf({ literals: ["r1.x"] }), checks: [measured("broken", async () => { throw failure; })], record })).then(() => undefined, (error: unknown) => error);
  ck.eq("a measure that throws fails closed with its error and no record", [thrown, records.length], [failure, 0]);

  events.length = 0;
  const reads = ["r1.x", "r2.x"];
  const fits = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: reads }), checks: [measured("gate", encodedBytes), measured("sealed response", async lists => (await encodedBytes(lists)) + 1_000)], record })));
  ck.eq("a placement that fits writes one record, with the lists that passed", [records.length, records[0]?.lists], [1, fits.lists]);
  ck.eq("and the record comes after every measure", [events[events.length - 1], events.filter(event => event === "record").length, events.slice(0, -1).every(event => event.startsWith("measure "))], ["record", 1, true]);

  records.length = 0;
  const cut = accepted(await placeLiteralRows(input({ rows: rowsOf({ literals: reads }), checks: [boundAt("gate", await bytesOf({ literalSubscribe: reads.slice(0, 1) }))], record })));
  ck.eq("a read grant past the budget is still recorded once, with the names left out", [records.length, cut.notCompiled], [1, ["r2.x"]]);
  console.log(`    B7 checked 5 gates: 3 failed with no record, 2 passed with one record each`);
});

finish();
