/**
 * `OpenCode2SessionSource`: what it hands over, and when, read through the paged 2.x message list.
 *
 * The first cells replay real sessions (`fixtures/opencode2-sessions.json`, redacted captures of an
 * OpenCode 2.2.5 server, polled while each turn ran). Reading a session snapshot by snapshot as it
 * grew must yield the records one read of the finished session yields, each one already final when
 * it was handed over. The constructed cells hold the states a capture is not sure to contain: a step
 * that has written nothing yet, a turn that ended over an unsettled element, a revert, a cursor deep
 * in a long session.
 *
 * Run: pnpm smoke:agui-opencode2-source
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { OpenCode2SessionSource, compareCursors2, type OpenCode2Element, type OpenCode2Message, type OpenCode2Record } from "../src/agui-source2.js";

const { check, finish, passed, failed } = createSuite();

/** Serves a message list as the server does: newest first, `size` per page, a keyset cursor that is
 *  still set on a last full page, and an empty page with no cursor after the last. */
function server(size: number) {
  let list: OpenCode2Message[] = [];
  let fetches = 0;
  return {
    set(next: OpenCode2Message[]): void {
      list = next;
    },
    fetches: () => fetches,
    page: async (next: string | undefined) => {
      fetches += 1;
      const desc = [...list].sort((a, b) => (a.id < b.id ? 1 : -1));
      const start = next === undefined ? 0 : desc.findIndex((m) => m.id < next);
      const data = start < 0 ? [] : desc.slice(start, start + size);
      return { data, cursor: { next: data.at(-1)?.id ?? null } };
    },
  };
}

/** A server that pages in the order messages were written, newest first, and names the next page by the id of the
 *  last message it returned: the paging a fork's copied ids need, since their order is not the order of the strings. */
function writeOrderServer(size: number) {
  let list: OpenCode2Message[] = [];
  return {
    set(next: OpenCode2Message[]): void {
      list = next;
    },
    page: async (next: string | undefined) => {
      const desc = [...list].reverse();
      const start = next === undefined ? 0 : desc.findIndex((m) => m.id === next) + 1 || desc.length;
      const data = desc.slice(start, start + size);
      return { data, cursor: { next: data.at(-1)?.id ?? null } };
    },
  };
}

const keyOf = (r: OpenCode2Record): string => `${r.message.id}:${r.index}${r.call ? ":call" : ""}`;
/** A tool's input, the part of its call that must be final when the call is handed over. */
const inputOf = (r: OpenCode2Record): string => JSON.stringify(r.element?.type === "tool" ? r.element.state.input ?? null : null);
const keys = (rs: { value: OpenCode2Record }[]): string => rs.map((r) => keyOf(r.value)).join(" ");

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "fixtures", "opencode2-sessions.json"), "utf8")) as {
  sessions: { name: string; snapshots: OpenCode2Message[][] }[];
};

for (const session of fixture.sessions) {
  const grown = server(2);
  const src = new OpenCode2SessionSource({ page: grown.page });
  const handed: { value: OpenCode2Record }[] = [];
  let cursor = "";
  for (const snapshot of session.snapshots) {
    grown.set(snapshot);
    const read = await src.read(cursor);
    handed.push(...read.records);
    cursor = read.cursor;
  }
  const whole = server(200);
  whole.set(session.snapshots.at(-1)!);
  const all = (await new OpenCode2SessionSource({ page: whole.page }).read("")).records;
  check(`replay:${session.name}: read as it grew, it yields what one read of the finished session yields`,
    keys(handed) === keys(all) && handed.length > 0, { grown: keys(handed), whole: keys(all) });
  const final = new Map(all.filter((r) => !r.value.call).map((r) => [keyOf(r.value), r.value]));
  const early = handed.filter((r) => {
    const last = final.get(keyOf({ ...r.value, call: undefined }));
    return last === undefined || (r.value.call ? inputOf(r.value) !== inputOf(last) : JSON.stringify(r.value.element ?? null) !== JSON.stringify(last.element ?? null));
  });
  check(`replay:${session.name}: every element was final when it was handed over, and a tool's call carried its final input`,
    early.length === 0, early.map((r) => keyOf(r.value)));
}

const user = (id: string, created = 1): OpenCode2Message => ({ id, type: "user", time: { created } });
const idle = (id: string): OpenCode2Message => ({ id, type: "idle", time: { created: 9 }, outcome: "succeeded" });
const step = (id: string, content: OpenCode2Element[], marks: { streamed?: number; completed?: number } = {}): OpenCode2Message => ({
  id, type: "assistant", time: { created: 2, ...marks }, content,
});
const text = (body: string): OpenCode2Element => ({ type: "text", text: body });
const tool = (id: string, status: "streaming" | "running" | "completed"): OpenCode2Element => ({
  type: "tool", id, name: "shell", state: { status, input: {} }, time: { created: 3 },
});

{
  const s = server(200);
  const src = new OpenCode2SessionSource({ page: s.page });
  s.set([user("msg_1"), step("msg_2", []), { id: "msg_3", type: "model-switched", time: { created: 4 } }]);
  const first = await src.read("");
  check("hold:a step with no output yields its header and holds every later record", keys(first.records) === "msg_1:-1 msg_2:-2", keys(first.records));
  s.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 5, completed: 6 }), { id: "msg_3", type: "model-switched", time: { created: 4 } }]);
  const second = await src.read(first.cursor);
  check("hold:once it writes and finishes, its element comes before the record it held", keys(second.records) === "msg_2:0 msg_3:-1", keys(second.records));
}

{
  const s = server(200);
  const src = new OpenCode2SessionSource({ page: s.page });
  s.set([user("msg_1"), step("msg_2", [tool("call_1", "completed"), text(""), tool("call_2", "running")])]);
  const first = await src.read("");
  check("settle:a finished tool's call and result are handed over before its step has finished streaming",
    keys(first.records) === "msg_1:-1 msg_2:-2 msg_2:0:call msg_2:0", keys(first.records));
  s.set([user("msg_1"), step("msg_2", [tool("call_1", "completed"), text("b"), tool("call_2", "running")], { streamed: 5 })]);
  const second = await src.read(first.cursor);
  check("settle:text is handed over once its step has streamed, and a running tool hands over its call and holds its result",
    keys(second.records) === "msg_2:1 msg_2:2:call", keys(second.records));
  s.set([user("msg_1"), step("msg_2", [tool("call_1", "completed"), text("b"), tool("call_2", "completed")], { streamed: 5, completed: 6 }), idle("msg_3")]);
  const third = await src.read(second.cursor);
  check("settle:the rest follows when the tool ends, then the turn end", keys(third.records) === "msg_2:2 msg_3:-1", keys(third.records));
}

{
  const s = server(200);
  const src = new OpenCode2SessionSource({ page: s.page });
  s.set([user("msg_1"), step("msg_2", [tool("call_1", "streaming")])]);
  const first = await src.read("");
  check("call:a tool still streaming its input holds the read at the header", keys(first.records) === "msg_1:-1 msg_2:-2", keys(first.records));
  s.set([user("msg_1"), step("msg_2", [tool("call_1", "completed")], { streamed: 5, completed: 6 }), idle("msg_3")]);
  const resumed = await src.read("msg_2:0:call").catch((e: Error) => ({ records: [], cursor: e.message }));
  check("call:a read resumed at a tool's call hands over its result next, then what follows",
    keys(resumed.records) === "msg_2:0 msg_3:-1" && resumed.cursor === "msg_3:-1", { records: keys(resumed.records), cursor: resumed.cursor });
}

{
  const s = server(200);
  s.set([user("msg_1"), step("msg_2", [text("")]), idle("msg_3")]);
  const read = await new OpenCode2SessionSource({ page: s.page }).read("");
  check("turn-end:a turn that ended settles an element its own marks never did",
    keys(read.records) === "msg_1:-1 msg_2:-2 msg_2:0 msg_3:-1", keys(read.records));
}

{
  const long = Array.from({ length: 25 }, (_, i) => user(`msg_${String(i + 1).padStart(2, "0")}`));
  const paged = server(4);
  paged.set(long);
  const src = new OpenCode2SessionSource({ page: paged.page });
  const all = await src.read("");
  check("paging:a session longer than a page is read whole from the start",
    all.records.length === 25 && keys(all.records) === long.map((m) => `${m.id}:-1`).join(" "), all.records.length);
  const before = paged.fetches();
  const tail = await src.read("msg_23:-1");
  check("paging:a read from a recent cursor fetches only the pages back to it",
    keys(tail.records) === "msg_24:-1 msg_25:-1" && paged.fetches() - before === 1, { tail: keys(tail.records), fetches: paged.fetches() - before });
}

{
  const s = server(200);
  const vanished: string[] = [];
  const src = new OpenCode2SessionSource({ page: s.page, onVanished: (c) => vanished.push(c) });
  s.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 5, completed: 6 })]);
  const first = await src.read("");
  s.set([user("msg_1"), step("msg_4", [])]);
  const again = await src.read(first.cursor);
  await src.read(first.cursor);
  check("revert:a cursor whose record was removed is reported once and the read goes on by order",
    first.cursor === "msg_2:0" && keys(again.records) === "msg_4:-2" && vanished.join(" ") === "msg_2:0", { cursor: first.cursor, vanished });
  s.set([user("msg_1"), step("msg_4", [text("c")], { streamed: 7, completed: 8 })]);
  const after = await src.read(first.cursor);
  check("revert:what is written after the revert is read", keys(after.records) === "msg_4:-2 msg_4:0", keys(after.records));
}

{
  const s = server(200);
  const src = new OpenCode2SessionSource({ page: s.page });
  check("end:an empty session ends at the empty cursor", (await src.end()) === "");
  s.set([user("msg_1"), step("msg_2", [text("a"), tool("call_1", "completed")], { streamed: 5, completed: 6 })]);
  const adopt = await src.read(undefined);
  check("end:an adopt hands over nothing and lands on the last element", adopt.records.length === 0 && adopt.cursor === "msg_2:1", adopt);
  s.set([user("msg_1"), step("msg_2", [text("a"), tool("call_1", "completed")], { streamed: 5, completed: 6 }), user("msg_3")]);
  check("end:only what is written after the adopt is read", keys((await src.read(adopt.cursor)).records) === "msg_3:-1");
}

{
  const src = new OpenCode2SessionSource({ page: server(200).page });
  let refused = 0;
  for (const bad of ["msg_1", ":0", "msg_1:", "msg_1:01", "msg_1:-2:call", "msg_1:x", "msg_1:0:x", "msg_1:-1:call", "msg_1:0:call:call"]) await src.read(bad).catch(() => (refused += 1));
  check("cursor:a malformed cursor is refused, never guessed at", refused === 9, refused);
}

{
  const s = server(200);
  const src = new OpenCode2SessionSource({ page: s.page });
  const notice: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 5 } };
  s.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 }), notice]);
  const first = await src.read("");
  check("fork:the notice a fork's own hook writes under a fixed id is no position, so the cursor stays on the last real record",
    keys(first.records) === "msg_1:-1 msg_2:-2 msg_2:0" && first.cursor === "msg_2:0" && (await src.end()) === "msg_2:0", { keys: keys(first.records), cursor: first.cursor });
  s.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 }), notice, user("msg_6"), step("msg_7", [text("b")], { streamed: 9, completed: 10 })]);
  check("fork:records written after the notice are read although their ids sort below it", keys((await src.read(first.cursor)).records) === "msg_6:-1 msg_7:-2 msg_7:0");
}

{
  const P = "msg_2525fcdfe001IGFoExykWn47VA";
  const Q = "msg_2525fcdff001IGFoExykWn47VA";
  const copies = (n: number) => Array.from({ length: n }, (_, i) => `${P}_${i + 1}`);
  const asStrings = [...copies(13)].sort();
  check("copies:the string order of a fork's copied ids puts _10 before _2, and the source's order undoes that: it puts _2 before _10",
    asStrings.indexOf(`${P}_10`) < asStrings.indexOf(`${P}_2`) && compareCursors2(`${P}_2:0`, `${P}_10:0`) < 0);
  const order = (ids: string[]) => ids.map((id) => id.slice(P.length + 1)).join(" ");
  const s = writeOrderServer(5);
  const user13: OpenCode2Message[] = copies(13).map((id, i) => (i % 3 === 0 ? user(id) : i % 3 === 1 ? step(id, [text("a")], { streamed: 5, completed: 6 }) : { id, type: "idle", time: { created: 9 }, outcome: "succeeded" as const }));
  s.set(user13);
  const src = new OpenCode2SessionSource({ page: s.page });
  const all = await src.read("");
  const messageIds = [...new Set(all.records.map((r) => r.value.message.id))];
  check("copies:the records of a fork's copied messages come in the order the source wrote them, over several pages", order(messageIds) === "1 2 3 4 5 6 7 8 9 10 11 12 13", order(messageIds));
  const live = "msg_2525fd000001ZZZZZZZZZZZZZZ";
  s.set([...user13, user(live)]);
  check("copies:a record written after the copies is read from the last copy's cursor, and a read from a middle copy starts after it",
    keys((await src.read(all.cursor)).records) === `${live}:-1` && keys((await src.read(`${P}_9:-1`)).records).startsWith(`${P}_10:-1 ${P}_11:-2`));
  // Each look-alike is placed against a copy of the same fork. Where the string order and the numeric order agree
  // the assertion cannot tell them apart, so each line says whether it discriminates: only the pairs whose string
  // order differs from their numeric order do. _10 vs _02 and _9 vs _1234567890 are such pairs: as copies they would
  // compare 10 > 2 and 9 < 1234567890, as look-alikes they compare as strings, the other way round.
  const lookalikes: Array<[string, string, number, boolean]> = [
    [`${P}_2:0`, `${Q}_10:0`, -1, false],
    [`${P}_10:0`, `${P}_02:0`, 1, true],
    [`${P}_9:0`, `${P}_1234567890:0`, 1, true],
    [`${P}:0`, `${P}_1:0`, -1, false],
  ];
  const wrong = lookalikes.filter(([a, b, want]) => Math.sign(compareCursors2(a, b)) !== want).map(([a, b]) => `${a.slice(-12)} vs ${b.slice(-12)}`);
  check("copies:ids that only look like a copy compare as strings (another fork's prefix, a leading zero, ten digits, no suffix); the leading-zero and ten-digit pairs are the ones whose numeric order would differ", wrong.length === 0, wrong);
  check("copies:ids with no copy among them compare as strings, as before", compareCursors2("msg_2:0", "msg_10:0") > 0 && compareCursors2("msg_a:0", "msg_b:0") < 0 && compareCursors2(`${live}:0`, `${P}_1:0`) > 0);
}

{
  const s = server(200);
  const src = new OpenCode2SessionSource({ page: s.page });
  const notice: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 5 } };
  s.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 })]);
  const first = await src.read("");
  s.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 }), notice]);
  const again = await src.read(first.cursor);
  check("fork:a read whose only new record is the notice hands over nothing and leaves the cursor where it was", again.records.length === 0 && again.cursor === first.cursor, again);
  s.set([notice]);
  const alone = await src.read("");
  check("fork:a session that holds only the notice reads nothing from the start and ends at the empty cursor", alone.records.length === 0 && alone.cursor === "" && (await src.end()) === "", alone);
}

{
  const P = "msg_2525fcdfe001IGFoExykWn47VA";
  const Q = "msg_2525fcdff001IGFoExykWn47VA";
  const ids = [`${P}_2`, `${P}_9`, `${P}_10`, `${P}_1234567890`, `${P}_1a`, `${P}_02`, `${P}_ZZ`, `${P}_`, P, `${Q}_5`, `${Q}_50`, "msg_1", "msg_10", "msg_2", "msg_fork_notice_ses_1", "msg_2525fd000001ZZZZZZZZZZZZZZ"];
  const before = (a: string, b: string): number => Math.sign(compareCursors2(`${a}:0`, `${b}:0`));
  const bad: string[] = [];
  for (const a of ids) for (const b of ids) {
    if (before(a, b) !== -before(b, a)) bad.push(`antisymmetry ${a.slice(-6)} ${b.slice(-6)}`);
    if ((a === b) !== (before(a, b) === 0)) bad.push(`equal ${a.slice(-6)} ${b.slice(-6)}`);
    for (const c of ids) if (before(a, b) < 0 && before(b, c) < 0 && before(a, c) >= 0) bad.push(`cycle ${a.slice(-6)} < ${b.slice(-6)} < ${c.slice(-6)}`);
  }
  check("order:the id order is a strict order over a mixed set of copies, look-alikes, unrelated ids and a notice: no pair disagrees with its reverse, no two different ids compare equal, and no three form a cycle",
    bad.length === 0, bad.slice(0, 4));
}

{
  const P = "msg_2525fcdfe001IGFoExykWn47VA";
  const s = writeOrderServer(2);
  const asst = (n: number, marks: { streamed?: number; completed?: number }): OpenCode2Message => step(`${P}_${n}`, [text(`t${n}`)], marks);
  const idle = (n: number): OpenCode2Message => ({ id: `${P}_${n}`, type: "idle", time: { created: 9 }, outcome: "succeeded" });
  // Write order: 1 user, 2 step, 3 idle, 4 user, 5 step, 6 idle, 7 user, 8 step, 9 step that never recorded its end, 10 idle, 11 user, 12 step, 13 idle.
  s.set([user(`${P}_1`), asst(2, { streamed: 3, completed: 4 }), idle(3), user(`${P}_4`), asst(5, { streamed: 3, completed: 4 }), idle(6), user(`${P}_7`), asst(8, { streamed: 3, completed: 4 }),
    asst(9, {}), idle(10), user(`${P}_11`), asst(12, { streamed: 3, completed: 4 }), idle(13)]);
  const src = new OpenCode2SessionSource({ page: s.page });
  const read = await src.read(`${P}_7:-1`);
  const got = keys(read.records).split(" ").map((k) => k.slice(P.length + 1)).join(" ");
  check("copies:a read that resumes at the 7th copy, two to a page, keeps paging past the page that ends at the 10th copy, which sorts below the 7th as a string, so the 8th and 9th copies are read, and the 9th, a step that never recorded its end, is settled by the idle after it",
    got === "8:-2 8:0 9:-2 9:0 10:-1 11:-1 12:-2 12:0 13:-1", got);
}

{
  const s = writeOrderServer(2);
  const note: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 5 } };
  s.set([user("msg_5"), step("msg_6", [text("a")], { streamed: 3, completed: 4 }), step("msg_7", [text("b")], { streamed: 6, completed: 7 }), note, step("msg_8", [text("c")], { streamed: 8, completed: 9 })]);
  const src = new OpenCode2SessionSource({ page: s.page });
  check("paging:a notice with an id at or below the resume point that ends a page does not stop the read: the older unread records are read",
    keys((await src.read("msg_6:0")).records) === "msg_7:-2 msg_7:0 msg_8:-2 msg_8:0");
  const only = writeOrderServer(1);
  only.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 }), note]);
  check("paging:a first page that holds only the notice does not make the session end at the empty cursor: end() goes on to the newest real message",
    (await new OpenCode2SessionSource({ page: only.page }).end()) === "msg_2:0", await new OpenCode2SessionSource({ page: only.page }).end());
}


{
  // An unforked session in which a step is written in the same millisecond as its prompt and its id sorts below
  // the prompt's. Every expected value below is what the source at origin/main returned over this list at each page
  // size (end, adopt, and reads from the start and from three cursors), so a session with no fork notice must
  // give exactly these, including the string order of the first record of a page.
  const U = "msg_2526aab00001ZZZZZZZZZZZZZZ", A = "msg_2526aab00001AAAAAAAAAAAAAA", I = "msg_2526aab00002AAAAAAAAAAAAAA";
  const U2 = "msg_2526aab10001ZZZZZZZZZZZZZZ", A2 = "msg_2526aab10001AAAAAAAAAAAAAA";
  const idle = (id: string): OpenCode2Message => ({ id, type: "idle", time: { created: 103 }, outcome: "succeeded" });
  const list = [user(U, 100), step(A, [text("a")], { streamed: 101, completed: 102 }), idle(I), user(U2, 200), step(A2, [text("b")], { streamed: 201, completed: 202 })];
  const ends: string[] = [];
  const reads: string[] = [];
  for (const size of [1, 2, 200]) {
    const w = writeOrderServer(size);
    w.set(list);
    const src = new OpenCode2SessionSource({ page: w.page });
    ends.push(`${await src.end()} ${(await src.read(undefined)).cursor}`);
    for (const from of ["", `${U}:-1`, `${I}:-1`]) {
      const r = await src.read(from);
      reads.push(`${size} ${from.slice(-16)}: ${keys(r.records)} => ${r.cursor}`);
    }
  }
  check("unforked:a session with no fork notice ends and adopts where the source at main put it, at every page size, though its last step's id sorts below its prompt's",
    ends.every((e) => e === `${A2}:0 ${A2}:0`), ends);
  // As the source at origin/main read it: records in the string order of their ids (a step before the prompt it
  // answers, in this list), and the cursor on the last of them.
  const fromStart = `${A}:-2 ${A}:0 ${U}:-1 ${I}:-1 ${A2}:-2 ${A2}:0 ${U2}:-1 => ${U2}:-1`;
  const fromU = `${I}:-1 ${A2}:-2 ${A2}:0 ${U2}:-1 => ${U2}:-1`;
  const fromI = `${A2}:-2 ${A2}:0 ${U2}:-1 => ${U2}:-1`;
  check("unforked:its reads from the start and from two cursors hand over what the source at main handed over, at every page size",
    reads.length === 9 && [0, 1, 2].every((k) => reads[3 * k]!.endsWith(`: ${fromStart}`) && reads[3 * k + 1]!.endsWith(`: ${fromU}`) && reads[3 * k + 2]!.endsWith(`: ${fromI}`)), reads);
}

{
  // A revert removed the message the saved cursor names, and nothing newer has been written: each poll has to cost
  // what it cost before, one page here, not a walk back through the whole session.
  const w = writeOrderServer(1);
  w.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 }), step("msg_3", [text("b")], { streamed: 6, completed: 7 })]);
  let fetches = 0;
  const vanished: string[] = [];
  const src = new OpenCode2SessionSource({ page: async (n) => { fetches += 1; return w.page(n); }, onVanished: (c) => vanished.push(c) });
  await src.read("msg_9:0");
  const first = fetches;
  fetches = 0;
  await src.read("msg_9:0");
  check("vanished:a cursor whose message a revert removed costs one page a poll, however often it is polled, and is reported once", first === 1 && fetches === 1 && vanished.length === 1, { first, again: fetches, vanished });
}

{
  // A saved position is never moved backwards. A seat that saved a fork notice as its position, and a session with
  // two notices, give the position back as it was and hand over nothing from before it.
  const P = "msg_2525fcdfe001IGFoExykWn47VA";
  const n1: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 5 } };
  const n2: OpenCode2Message = { id: "msg_fork_notice_ses_2", type: "synthetic", time: { created: 50 } };
  const copies = [user(`${P}_1`), step(`${P}_2`, [text("a")], { streamed: 3, completed: 4 })];
  const live = (n: number): OpenCode2Message[] => [user(`msg_25260000${n}0aaaaaaaaaaaaaaaa`, 100 * n), step(`msg_25260000${n}1aaaaaaaaaaaaaaaa`, [text("b")], { streamed: 100 * n + 2, completed: 100 * n + 3 })];
  const given = (id: string) => `${id}:-1`;
  const w = writeOrderServer(2);
  const cases: Array<[string, OpenCode2Message[], string]> = [
    ["one notice", [...copies, n1, ...live(1)], given(n1.id)],
    ["two notices, saved at the second", [...copies, n1, ...live(1), n2, ...live(2)], given(n2.id)],
    ["two notices, saved at the first", [...copies, n1, ...live(1), n2, ...live(2)], given(n1.id)],
  ];
  // "Below" is in the order the messages were written, which is the order a session has. By the order of the ids a
  // notice sits above everything written after it, so that order cannot say which of two positions is earlier.
  const at = (list: OpenCode2Message[], cursor: string): number => list.findIndex((m) => m.id === cursor.replace(/:-?\d+(:call)?$/, ""));
  const moved: string[] = [];
  for (const [name, list, saved] of cases) {
    w.set(list);
    const r = await new OpenCode2SessionSource({ page: w.page }).read(saved);
    if (at(list, r.cursor) < at(list, saved) || r.records.length > 0) moved.push(`${name}: ${r.cursor} ${keys(r.records)}`);
  }
  w.set([...copies, n1]);
  const quiet = await new OpenCode2SessionSource({ page: w.page }).read(given(n1.id));
  if (at([...copies, n1], quiet.cursor) < 2 || quiet.records.length > 0) moved.push(`notice last: ${quiet.cursor}`);
  check("never-back:a position saved on a fork notice is never moved to an earlier message and nothing is handed over from a read that starts there, with one notice, two, or the notice last", moved.length === 0, moved);
  w.set([...copies, n1, ...live(1)]);
  const forward = await new OpenCode2SessionSource({ page: w.page }).read(`${P}_2:0`);
  check("never-back:a position before the notice still moves forward over it, to the last record after it", forward.cursor === `msg_25260000${1}1aaaaaaaaaaaaaaaa:0` && keys(forward.records).startsWith(`msg_25260000${1}0aaaaaaaaaaaaaaaa:-1`), { cursor: forward.cursor });
}

{
  // A message of the session that a revert removed had the id a `synthetic` message now has: the cursor on it is
  // gone, which is the vanished path, and the read neither moves the cursor nor hands anything over.
  const w = writeOrderServer(200);
  const notice: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 5 } };
  w.set([user("msg_1"), step("msg_2", [text("a")], { streamed: 3, completed: 4 }), notice, user("msg_6"), step("msg_7", [text("b")], { streamed: 9, completed: 10 })]);
  const vanished: string[] = [];
  const src = new OpenCode2SessionSource({ page: w.page, onVanished: (c) => vanished.push(c) });
  const r = await src.read("msg_fork_notice_ses_1:0");
  check("vanished:a cursor on a real message whose id is a notice's is the vanished path: reported once, the cursor kept, nothing handed over",
    vanished.join(" ") === "msg_fork_notice_ses_1:0" && r.cursor === "msg_fork_notice_ses_1:0" && r.records.length === 0, { vanished, cursor: r.cursor, records: keys(r.records) });
}

{
  // A seat that was stuck before the upgrade. The source it ran on read a fork from the start in string order, so its
  // read position is the fork notice (above every id written after it), and the live turns written after the fork
  // sit behind that position for good. Pinned here as the source behaves today: the cursor matches no record,
  // nothing is handed over, the position is kept, and the log line is the one a revert gets.
  const P = "msg_2525fcdfe001IGFoExykWn47VA";
  const notice: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 5 } };
  const copies = [user(`${P}_1`), step(`${P}_2`, [text("a")], { streamed: 3, completed: 4 })];
  const turn = (n: number): OpenCode2Message[] => [user(`msg_25260000${n}0aaaaaaaaaaaaaaaa`, 100 * n), step(`msg_25260000${n}1aaaaaaaaaaaaaaaa`, [text("b")], { streamed: 100 * n + 2, completed: 100 * n + 3 })];
  const saved = `${notice.id}:-1`;
  const w = writeOrderServer(2);
  const logged: string[] = [];
  const src = new OpenCode2SessionSource({ page: w.page, onVanished: (c) => logged.push(c), onStuck: (c) => logged.push(`stuck ${c}`) });
  w.set([...copies, notice, ...turn(1)]);
  const first = await src.read(saved);
  w.set([...copies, notice, ...turn(1), ...turn(2)]);
  const later = await src.read(saved);
  check("stuck:a seat saved on the fork notice by the old source is handed nothing on its first read, nor after a new turn is written, and keeps its position",
    first.records.length === 0 && later.records.length === 0 && first.cursor === saved && later.cursor === saved, { first: keys(first.records), later: keys(later.records), cursor: later.cursor });
  check("stuck:the log line for that seat says its position is on a fork notice that is not a revert, once, and the vanished line is not used",
    logged.length === 1 && logged[0] === `stuck ${saved}`, logged);
}

const EXPECTED = 49;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
