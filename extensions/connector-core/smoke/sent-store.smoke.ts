/**
 * The read-back store behind `sent` and `sent-item` (SPEC 13.22, revision 8), over the real command
 * lane and the real compiled output contracts, with a fake serve context whose `replyFits` encodes the
 * reply the way the principal route does.
 *
 * It holds: every reply validates against its pinned contract; a list is the whole retained set
 * (`items + dropped = accepted`, `n` ascending, unfinished never evicted); the first command is item 1
 * even when refused at once; the store gives `n` before the reply; a body is cut at a code point, with
 * lone surrogates normalised and the preview taken from the same string; the `sent-item` fit returns a
 * stored body whole when it fits and prices later bodies per candidate; late reports replace, credit
 * the old answer, never evict their own item, and stop at two per item once admission stops; the
 * reserve refuses admission with room left for every step an admitted item still needs; an unauthed
 * mesh keeps nothing.
 *
 * Run: pnpm smoke:sent-store
 */
import { AGENT_CONTRACTS, AGENT_SENT_ITEMS_MAX, firstCommandId, type EpPrincipalServeContext, type SentItemOutput, type SentOutput } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { CommandRefused, createCommandLane, type CommandDispatcher } from "../src/agent-commands.js";
import { SENT_ITEM_REPLY_CEILING, SENT_SEQ_RESERVE, createSentStore, fitDetail } from "../src/sent-store.js";

const { check, finish } = createSuite();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const enc = new TextEncoder();
const ECHO = "E".repeat(64);
const encoded = (data: unknown): number => enc.encode(JSON.stringify({ v: 1, id: ECHO, ok: true, data })).length;
const UID = "u0000000000000000000000000";
const ctx = (args: Record<string, unknown>, ceiling = SENT_ITEM_REPLY_CEILING) => ({
  request: { args, id: ECHO }, principal: { owner: "u_a", actor: "agent", uid: UID, runtimeId: "rt1" }, caller: { owner: "u_a", actor: "web", uid: "u1" },
  replyFits: (data: unknown, c: number) => encoded(data) <= Math.min(c, ceiling),
}) as unknown as EpPrincipalServeContext;
const handler = (handlers: { command: string; handler: (c: EpPrincipalServeContext) => unknown }[], name: string) => handlers.find((h) => h.command === name)!.handler;
const valid = (command: "sent" | "sent-item", data: unknown): boolean => AGENT_CONTRACTS[command].output.validate(JSON.parse(JSON.stringify(data)));

function harness(o: { refuse?: boolean } = {}) {
  const gates: (() => void)[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command", "skill"]),
    images: true,
    async list() { return []; },
    dispatch: () => (o.refuse ? Promise.reject(new CommandRefused("failed-precondition", "no")) : new Promise<void>((r) => gates.push(r))),
    turn: () => new Promise<void>((r) => gates.push(r)),
  };
  return { dispatcher, gates };
}
async function seat(o: { authed?: boolean; seqMax?: number; refuse?: boolean; publishes?: boolean } = {}) {
  const h = harness(o);
  if (o.publishes) Object.assign(h.dispatcher, { publishesTurns: true });
  const store = createSentStore({ authed: o.authed ?? true, seqMax: o.seqMax });
  const lane = createCommandLane(h.dispatcher, () => {}, undefined, store.serves ? store : undefined);
  const call = (name: string, args: Record<string, unknown>) => lane.handlers.find((x) => x.command === name)!.handler(ctx(args));
  const list = async () => (await handler(store.handlers, "sent")(ctx({}))) as SentOutput;
  const detail = async (id: string, ceiling?: number) => (await handler(store.handlers, "sent-item")(ctx({ id }, ceiling))) as SentItemOutput;
  return { ...h, store, lane, call, list, detail };
}
const listInvariant = (l: SentOutput): boolean =>
  l.items.length + l.dropped === l.accepted && l.items.every((it, i) => i === 0 || it.n > l.items[i - 1]!.n) && new Set(l.items.map((x) => x.id)).size === l.items.length;

// ---- lists ----------------------------------------------------------------------------------------
{
  const s = await seat();
  const t = (await s.call("turn", { text: "hello 🚀" })) as { id: string };
  const c = (await s.call("command", { target: "command", name: "compact", args: "now" })) as { id: string };
  let l = await s.list();
  check("a list validates against the pinned sent contract", valid("sent", l), AGENT_CONTRACTS.sent.output.validate.errors);
  check("it lists both items in admission order with n 1 and 2, queued", same(l.items.map((x) => [x.id, x.n, x.status]), [[t.id, 1, "queued"], [c.id, 2, "queued"]]) && l.accepted === 2 && l.dropped === 0);
  check("a turn carries its preview, a command its target, name and args flag", l.items[0]!.kind === "turn" && (l.items[0] as { preview?: string }).preview === "hello 🚀"
    && l.items[1]!.kind === "command" && same([(l.items[1] as { target: string }).target, (l.items[1] as { name: string }).name, (l.items[1] as { args?: true }).args], ["command", "compact", true]));
  const seq0 = l.seq;
  void s.lane.dispatchNext();
  await new Promise((r) => setImmediate(r));
  l = await s.list();
  check("a take moves seq and the item reads taken", l.seq > seq0 && l.items[0]!.status === "taken");
  s.gates.shift()!();
  await new Promise((r) => setImmediate(r));
  l = await s.list();
  check("the harness accepting it reads started", l.items[0]!.status === "started" && listInvariant(l));
  check("presence counts the one item still queued", same(s.store.presence(), { waiting: 1, seq: l.seq }));
}
{
  // The first command is item 1, also when it is refused at once.
  const store = createSentStore({ authed: true });
  createCommandLane(undefined, () => {}, { id: firstCommandId("goal-1"), target: "skill", name: "review", args: "" }, store);
  const l = (await handler(store.handlers, "sent")(ctx({}))) as SentOutput;
  check("a seeded first command refused at once is item 1, ended refused", l.items.length === 1 && l.items[0]!.n === 1 && l.items[0]!.status === "refused" && (l.items[0] as { code?: string }).code === "failed-precondition" && valid("sent", l), l);
}
{
  // Retention: 128 rows, oldest ended evicted first, unfinished never.
  const s = await seat({ refuse: true });
  const ids: string[] = [];
  for (let i = 0; i < AGENT_SENT_ITEMS_MAX + 10; i++) {
    ids.push(((await s.call("command", { target: "command", name: `c${i}` })) as { id: string }).id);
    await s.lane.dispatchNext();
  }
  const kept = (await s.call("turn", { text: "still queued" })) as { id: string };
  const l = await s.list();
  check(`at most ${AGENT_SENT_ITEMS_MAX} rows, the oldest ended evicted, and the list adds up`, l.items.length === AGENT_SENT_ITEMS_MAX && l.dropped === 11 && l.accepted === 139 && listInvariant(l) && valid("sent", l), { len: l.items.length, dropped: l.dropped, accepted: l.accepted });
  check("the unfinished turn is kept", l.items.some((x) => x.id === kept.id && x.status === "queued"));
  check("a row absent from the list is not kept: sent-item answers not-found, not-executed", await s.detail(ids[0]!).then(() => "found", (e: { code?: string; outcome?: string }) => `${e.code}/${e.outcome}`) === "not-found/not-executed");
}

// ---- details -------------------------------------------------------------------------------------
{
  const s = await seat();
  const t = (await s.call("turn", { text: "hi" })) as { id: string };
  const d = await s.detail(t.id);
  check("a detail validates against the pinned sent-item contract and names the requested id", valid("sent-item", d) && d.id === t.id && d.text === "hi" && d.cut === undefined, d);
  check("a detail carries no row: no item, no status, no preview", !("item" in d) && !("status" in d) && !("preview" in d));
  const img = (await s.call("turn", { text: "", images: [{ mimeType: "image/png", data: "iVBORw0KGgo=" }] })) as { id: string };
  const di = await s.detail(img.id);
  const li = (await s.list()).items.find((x) => x.id === img.id) as { preview?: string; images?: number };
  check("an image-only turn lists images and no preview, and its detail has no text", li.images === 1 && li.preview === undefined && di.text === undefined && valid("sent-item", di));
  const c = (await s.call("command", { target: "command", name: "x" })) as { id: string };
  const dc = await s.detail(c.id);
  check("a command with no args and no answer has neither text nor output", dc.text === undefined && dc.output === undefined && valid("sent-item", dc));
}
{
  // A dispatcher that resolves with `output` has it kept before the command reads started.
  const s = await seat();
  let readAtStart: SentItemOutput | undefined;
  const c = (await s.call("command", { target: "command", name: "compact" })) as { id: string };
  s.dispatcher.dispatch = async () => ({ output: "Compaction scheduled." });
  const lane = s.lane as unknown as { dispatchNext(): Promise<string> };
  const ran = await lane.dispatchNext();
  readAtStart = await s.detail(c.id);
  const item = (await s.list()).items.find((x) => x.id === c.id) as { status?: string; output?: { bytes: number } };
  check("a command whose dispatch answers output keeps it: sent-item has it once the command reads started",
    ran === "dispatched" && item.status === "started" && readAtStart.output === "Compaction scheduled." && item.output?.bytes === 21 && valid("sent-item", readAtStart), { ran, item, readAtStart });
  const quiet = (await s.call("command", { target: "command", name: "rewind", args: "1" })) as { id: string };
  s.dispatcher.dispatch = async () => ({ output: "" });
  await lane.dispatchNext();
  check("an empty output is not kept", (await s.detail(quiet.id)).output === undefined);
}
{
  // Normalisation and the preview come from one string.
  const s = await seat();
  const t = (await s.call("turn", { text: "\uD800x" })) as { id: string };
  const l = await s.list();
  const d = await s.detail(t.id);
  check("a lone surrogate becomes U+FFFD in the stored text and the preview alike", (l.items[0] as { preview?: string }).preview === "\uFFFDx" && d.text === "\uFFFDx");
  const long = "🚀".repeat(250);
  const t2 = (await s.call("turn", { text: long })) as { id: string };
  const p = ((await s.list()).items.find((x) => x.id === t2.id) as { preview?: string }).preview!;
  check("the preview is the first 200 code points of the text", Array.from(p).length === 200 && long.startsWith(p));
}

// ---- the fit -------------------------------------------------------------------------------------
{
  const head = { runtime: { id: "rt1", startedAt: 0 }, seq: 3, id: "a".repeat(26), state: { kind: "started" as const } };
  const body = (text: string, of = enc.encode(text).length) => ({ text, bytes: enc.encode(text).length, of });
  const fits = (data: unknown) => encoded(data) <= SENT_ITEM_REPLY_CEILING;
  // A whole body that exactly fills the ceiling is returned whole, though one byte shorter with its
  // mark would not fit.
  const shell = encoded({ ...head, output: "" });
  const L = SENT_ITEM_REPLY_CEILING - shell;
  const whole = fitDetail(head, { output: body("a".repeat(L)) }, fits);
  check("a stored body that exactly fills the reply is returned whole, with no cut", whole.output!.length === L && whole.cut === undefined && encoded(whole) === SENT_ITEM_REPLY_CEILING);
  check("one byte shorter with its mark would not fit", encoded({ ...head, output: "a".repeat(L - 1), cut: { output: { of: L, kept: L - 1 } } }) > SENT_ITEM_REPLY_CEILING);
  // Later bodies are priced per candidate.
  let witness = false;
  for (let t = 1; t <= 80 && !witness; t++) {
    const out = fitDetail(head, { output: body("a".repeat(600000)), text: body("b".repeat(t)) }, fits);
    const more = out.output!.length + 1;
    const oneMoreFits = ["b".repeat(t), ""].some((tx) => {
      const cut = { output: { of: 600000, kept: more }, ...(tx === "" ? { text: { of: t, kept: 0 } } : {}) };
      return encoded({ ...head, output: "a".repeat(more), text: tx, cut }) <= SENT_ITEM_REPLY_CEILING;
    });
    if (encoded(out) <= SENT_ITEM_REPLY_CEILING && !oneMoreFits && valid("sent-item", out)) witness = true;
  }
  check("with output and text, the output prefix is maximal under every form of the text", witness);
  const four = fitDetail(head, { output: body("🚀".repeat(200000)) }, fits);
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  check("a cut is at a code point: no lone surrogate, and kept is the returned body's UTF-8 size",
    !lone.test(four.output!) && four.cut?.output?.kept === enc.encode(four.output!).length && four.cut.output.of === 800000);
}
{
  // A body the store cut at admission is marked against what the agent accepted.
  const s = await seat();
  const big = "x".repeat(600000);
  const t = (await s.call("turn", { text: big })) as { id: string };
  const d = await s.detail(t.id);
  check("a 600,000-byte turn comes back cut to the floor, marked of 600000", d.cut?.text?.of === 600000 && (d.cut.text.kept ?? 0) < 600000 && encoded(d) <= SENT_ITEM_REPLY_CEILING && valid("sent-item", d), d.cut);
}

// ---- late reports --------------------------------------------------------------------------------
{
  const s = await seat();
  const c = (await s.call("command", { target: "command", name: "compact" })) as { id: string };
  void s.lane.dispatchNext();
  await new Promise((r) => setImmediate(r));
  s.gates.shift()!();
  await new Promise((r) => setImmediate(r));
  const before = (await s.list()).seq;
  s.store.output(c.id, "done");
  let l = await s.list();
  let d = await s.detail(c.id);
  check("a late answer moves seq, lists output.bytes, and the detail returns it whole", l.seq === before + 1 && same((l.items[0] as { output?: unknown }).output, { bytes: 4 }) && d.output === "done" && valid("sent-item", d));
  s.store.output(c.id, "");
  l = await s.list();
  d = await s.detail(c.id);
  check("an empty answer replaces it: output.bytes 0 and an unmarked empty output", same((l.items[0] as { output?: unknown }).output, { bytes: 0 }) && d.output === "" && d.cut === undefined && valid("sent-item", d));
  s.store.run(c.id, { threadId: "t1", runId: "r1", messageId: "m1" });
  l = await s.list();
  check("a late run is listed on the item", same(l.items[0]!.run, { threadId: "t1", runId: "r1", messageId: "m1" }) && valid("sent", l));
  const seqNow = l.seq;
  s.store.run(c.id, { threadId: "t 1", runId: "r1" });
  s.store.output("z".repeat(26), "for nobody");
  check("a run with a whitespace id, and a report for an id not kept, change nothing", (await s.list()).seq === seqNow);
}

// ---- the reserve ---------------------------------------------------------------------------------
{
  const SEQ_MAX = SENT_SEQ_RESERVE + 60;
  const s = await seat({ seqMax: SEQ_MAX, refuse: true });
  let refused: unknown;
  const ids: string[] = [];
  for (let i = 0; i < 100 && !refused; i++) {
    try { ids.push(((await s.call("command", { target: "command", name: `r${i}` })) as { id: string }).id); await s.lane.dispatchNext(); }
    catch (e) { refused = e; }
  }
  const l = await s.list();
  check("admission is refused resource-exhausted before the reserve is touched", (refused as { code?: string })?.code === "resource-exhausted" && l.seq + SENT_SEQ_RESERVE <= SEQ_MAX + 1, { seq: l.seq, refused: String(refused) });
  for (const id of l.items.map((x) => x.id)) { s.store.output(id, "a"); s.store.output(id, "b"); }
  const after = await s.list();
  check("every kept row still takes two late reports within the bound", after.seq <= SEQ_MAX && after.items.every((x) => (x as { output?: { bytes: number } }).output?.bytes === 1), { seq: after.seq });
  const seq2 = after.seq;
  for (const id of after.items.map((x) => x.id)) s.store.output(id, "c");
  check("a third report after admission stopped is ignored, and seq never passes its bound", (await s.list()).seq === seq2);
}
{
  // Late reports alone, with no admission after them, reach the reserve: the take's end still fits.
  const SEQ_MAX = SENT_SEQ_RESERVE + 2;
  const s = await seat({ seqMax: SEQ_MAX });
  const c = (await s.call("command", { target: "command", name: "slow" })) as { id: string };
  void s.lane.dispatchNext();
  await new Promise((r) => setImmediate(r));
  check("the item is taken at seq 2", (await s.list()).seq === 2 && (await s.list()).items[0]!.status === "taken");
  for (let i = 0; i < SENT_SEQ_RESERVE; i++) s.store.output(c.id, `answer ${i}`);
  const mid = await s.list();
  check("reports that reach the reserve stop at two once inside it, so the reserve is not spent", mid.seq < SEQ_MAX, { seq: mid.seq });
  s.gates.shift()!();
  await new Promise((r) => setImmediate(r));
  const end = await s.list();
  check("the take's end still moves its row to started", end.items[0]!.status === "started" && end.seq <= SEQ_MAX, { seq: end.seq, status: end.items[0]!.status });
  check("and sent-item agrees", (await s.detail(c.id)).state.kind === "started");
}
{
  // Before the reserve, a report always replaces the previous one.
  const s = await seat();
  const c = (await s.call("command", { target: "command", name: "x" })) as { id: string };
  for (const v of ["a", "bb", "ccc"]) s.store.output(c.id, v);
  check("a third report before the reserve replaces the answer", ((await s.list()).items[0] as { output?: { bytes: number } }).output?.bytes === 3);
}

// ---- open mesh -----------------------------------------------------------------------------------
{
  const s = await seat({ authed: false });
  await s.call("turn", { text: "private" });
  const answers = await Promise.all(["sent", "sent-item"].map((n) => Promise.resolve().then(() => handler(s.store.handlers, n)(ctx({ id: "a".repeat(26) }))).then(() => "ok", (e: { code?: string; outcome?: string }) => `${e.code}/${e.outcome}`)));
  check("on a mesh that does not authenticate the owner, both answer unimplemented, not-executed, and nothing is kept", same(answers, ["unimplemented/not-executed", "unimplemented/not-executed"]) && !s.store.serves);
}

// ---- published -----------------------------------------------------------------------------------
{
  const s = await seat({ publishes: true });
  await s.call("turn", { text: "shown publicly" });
  const l = await s.list();
  check("a connector that publishes owner turns marks the turn published at admission", (l.items[0] as { published?: true }).published === true && valid("sent", l));
}

finish();
