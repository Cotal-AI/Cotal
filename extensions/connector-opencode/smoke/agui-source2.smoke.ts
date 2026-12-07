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
  check("copies:the sort of a fork's copied ids by string puts _10 before _2, which is what a numeric order must undo",
    asStrings.indexOf(`${P}_10`) < asStrings.indexOf(`${P}_2`));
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
  check("copies:ids that only look like a copy compare as strings: another fork's prefix, a suffix with a leading zero, a suffix too long, no suffix",
    compareCursors2(`${P}_2:0`, `${Q}_10:0`) < 0 && compareCursors2(`${P}_10:0`, `${P}_02:0`) > 0 && compareCursors2(`${P}_9:0`, `${P}_1234567890:0`) > 0 && compareCursors2(`${P}:0`, `${P}_1:0`) < 0,
    [compareCursors2(`${P}_2:0`, `${Q}_10:0`), compareCursors2(`${P}_10:0`, `${P}_02:0`), compareCursors2(`${P}_9:0`, `${P}_1234567890:0`), compareCursors2(`${P}:0`, `${P}_1:0`)]);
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
    for (const c of ids) if (before(a, b) < 0 && before(b, c) < 0 && before(a, c) >= 0) bad.push(`cycle ${a.slice(-6)} < ${b.slice(-6)} < ${c.slice(-6)}`);
  }
  check("order:the id order is a strict order over a mixed set of copies, look-alikes, unrelated ids and a notice: no pair disagrees with its reverse and no three form a cycle",
    bad.length === 0, bad.slice(0, 4));
  const sorted = (xs: string[]) => [...xs].sort((a, b) => before(a, b)).join(" ");
  check("order:the same set sorts to the same order whichever way it comes in", sorted(ids) === sorted([...ids].reverse()) && sorted(ids) === sorted([...ids.slice(8), ...ids.slice(0, 8)]));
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
  const note: OpenCode2Message = { id: "msg_0_note", type: "synthetic", time: { created: 5 } };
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
  const P = "msg_2525fcdfe001IGFoExykWn47VA";
  const notice: OpenCode2Message = { id: "msg_fork_notice_ses_1", type: "synthetic", time: { created: 1_000 } };
  const idle = (id: string): OpenCode2Message => ({ id, type: "idle", time: { created: 9 }, outcome: "succeeded" });
  const copies = [user(`${P}_1`), step(`${P}_2`, [text("a")], { streamed: 3, completed: 4 }), idle(`${P}_3`)];
  const live = [user("msg_2526000000aaaaaaaaaaaaaaaa", 2_000), step("msg_2526000001aaaaaaaaaaaaaaaa", [text("b")], { streamed: 2_002, completed: 2_003 }), idle("msg_2526000002aaaaaaaaaaaaaaaa")];
  // Saved by a seat that ran before the notice was skipped: its cursor is the notice, which sorts above every record
  // the fork wrote after it. In write order the list is the copies, the notice, then the fork's own turns.
  const saved = "msg_fork_notice_ses_1:-1";
  for (const size of [200, 2]) {
    const s = writeOrderServer(size);
    s.set([...copies, notice, ...live]);
    const vanished: string[] = [];
    const src = new OpenCode2SessionSource({ page: s.page, onVanished: (c) => vanished.push(c) });
    const read = await src.read(saved);
    const lastLive = live[2]!.id;
    check(`saved:a seat saved at the notice (page size ${size}) reads the fork's own turns, replaces the saved cursor, and reports no revert`,
      keys(read.records) === `${live[0]!.id}:-1 ${live[1]!.id}:-2 ${live[1]!.id}:0 ${lastLive}:-1` && read.cursor === `${lastLive}:-1` && vanished.length === 0, { keys: keys(read.records), cursor: read.cursor, vanished });
    const again = await src.read(read.cursor);
    check(`saved:the healed cursor reads on from there and republishes nothing (page size ${size})`, again.records.length === 0 && again.cursor === read.cursor && vanished.length === 0, again);
  }
  const quiet = writeOrderServer(200);
  quiet.set([...copies, notice]);
  const none = await new OpenCode2SessionSource({ page: quiet.page }).read(saved);
  check("saved:when nothing newer than the notice is settled the cursor is still replaced, by the position of the last inherited record",
    none.records.length === 0 && none.cursor === `${P}_3:-1`, none);
  const reverted: string[] = [];
  quiet.set([...copies]);
  const gone = await new OpenCode2SessionSource({ page: quiet.page, onVanished: (c) => reverted.push(c) }).read(saved);
  check("saved:a cursor whose message is gone and was no notice is still reported as a revert, and left where it was", reverted.join(" ") === saved && gone.cursor === saved && gone.records.length === 0, { reverted, cursor: gone.cursor });
}

const EXPECTED = 48;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
