/**
 * What the next OpenCode prompt says about a message whose turn failed, with no broker and no OpenCode: the shipped
 * batch and the shipped session readers over a real MeshAgent. OpenCode 1.19.6 and 2.6.7 keep a prompt they took when
 * the model then fails. `turn-wedge` drives the same through both plugins.
 *
 * Run: pnpm smoke:opencode-failed-turn-words
 */
import type { CotalMessage, Delivery } from "@cotal-ai/core";
import { formatUnheld, MeshAgent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { OpenCodeMessageWithParts } from "../src/agui-source.js";
import type { OpenCode2Message, OpenCode2MessagePage } from "../src/agui-source2.js";
import { SurfacedBatch } from "../src/plugin-seams.js";
import { userTexts1, userTexts2 } from "../src/user-texts.js";

const { check, finish } = createSuite();

function seat(said: () => AsyncIterable<readonly string[]>) {
  const agent = new MeshAgent({
    name: "coder", space: "main", connector: "opencode", kind: "agent", servers: "nats://127.0.0.1:4222", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [],
  });
  agent.on("error", () => {});
  const inner = agent as unknown as { _connected: boolean; _transportConnected: boolean; ep: { emit(name: string, ...args: unknown[]): void } };
  Object.assign(inner, { _connected: true, _transportConnected: true });
  const acked: string[] = [];
  const taken: string[] = [];
  const arrive = (id: string, kind: "dm" | "anycast", name = id): void => {
    const message = { id, ts: Date.now(), space: "main", from: { id: "peer", name: "Peer" }, ...(kind === "dm" ? { to: agent.id } : { toService: "coder" }), parts: [{ kind: "text", text: `text of ${name}` }] } as CotalMessage;
    const delivery: Delivery = {
      durable: true, ack: () => { acked.push(name); }, nak: () => {}, redelivery: { deliveryCount: 1, ackWaitMs: 60_000, working: () => {} },
      ...(kind === "anycast" ? { take: async () => { taken.push(name); return { taken: true as const }; } } : {}),
    };
    inner.ep.emit("message", message, delivery, { historical: false, kind });
  };
  const dm = (id: string): void => arrive(id, "dm");
  const batch = new SurfacedBatch(agent, said);
  /** What the next prompt carries of the inbox. */
  const next = async (closed = (): boolean => false): Promise<string | undefined> => {
    const shown = await batch.showable(closed);
    return shown && batch.inject(shown);
  };
  return { agent, batch, acked, taken, arrive, dm, next };
}
const GO_ON = "is already in this conversation, so it is not repeated. Go on where it stopped.";
const holds = (text: string | undefined, id: string): boolean => text?.includes(`text of ${id}`) === true;

/** A 1.x session: the messages it lists, and how often it was asked. */
function session1() {
  const messages: OpenCodeMessageWithParts[] = [], reads = { n: 0, refuse: false };
  const add = (role: string, ...texts: string[]): void => {
    messages.push({ info: { id: `m${messages.length}`, role }, parts: texts.map((text) => ({ type: "text", text })) } as unknown as OpenCodeMessageWithParts);
  };
  const said = () => userTexts1(async () => {
    reads.n += 1;
    if (reads.refuse) throw new Error("503 the session cannot be read");
    return messages;
  });
  return { add, reads, said };
}

{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  const first = await s.next();
  check("a message is sent in full, without a look into the session", holds(first, "task") && !first!.includes("earlier turn") && session.reads.n === 0, first);
  session.add("user", "the briefing", first!);
  s.batch.abandon();
  const second = await s.next();
  check("after its turn failed the agent is told to go on, and the message is not repeated", second?.includes(GO_ON) === true && !holds(second, "task") && session.reads.n === 1, second);
  s.batch.ack();
  check("it is acknowledged when that turn ends well", s.acked.join() === "task" && s.agent.inboxPreview().length === 0, s.acked);
  s.dm("later");
  const third = await s.next();
  check("an ordinary message afterwards is sent as always, without a look", holds(third, "later") && !third!.includes("earlier turn") && session.reads.n === 1, third);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  const first = await s.next();
  session.add("user", first!);
  s.batch.abandon();
  s.dm("second");
  const next = await s.next();
  check("a message that came after the failed turn is sent in full beside the word to go on", next?.includes(GO_ON) === true && !holds(next, "task") && holds(next, "second"), next);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  const first = await s.next();
  session.add("user", "the owner's own words");
  session.add("assistant", `The message was: ${first}`);
  s.batch.abandon();
  const next = await s.next();
  check("a message that no user message of the session holds is sent again in full", holds(next, "task") && !next!.includes("earlier turn"), next);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  session.add("user", (await s.next())!);
  s.batch.abandon();
  session.reads.refuse = true;
  const unread = await s.next();
  session.reads.refuse = false;
  const next = await s.next();
  check("while the session cannot be read nothing is sent, and the next try reads it again", unread === undefined && next?.includes(GO_ON) === true, { unread, next });
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  session.add("user", (await s.next())!);
  s.batch.abandon();
  s.arrive("request", "anycast");
  session.reads.refuse = true;
  await s.next();
  const unread = s.taken.length;
  session.reads.refuse = false;
  const before = session.reads.n;
  await s.next(() => session.reads.n > before);
  const closed = s.taken.length, looked = session.reads.n - before;
  const next = await s.next();
  check("a role request is not taken while the session cannot be read", unread === 0, s.taken);
  check("or when the prompt no longer goes out once it was read", closed === 0 && looked === 1, { taken: s.taken, looked });
  check("it is taken right before it is shown", s.taken.join() === "request" && holds(next, "request") && next?.includes(GO_ON) === true, next);
}
{
  const session = session1(), s = seat(session.said);
  s.dm("task");
  session.add("user", (await s.next())!);
  s.batch.abandon();
  // A turn that carries another message ends well before the first one is shown again.
  s.dm("other");
  const other = s.agent.peekInbox("automatic").find((item) => item.id === "other")!;
  s.batch.surface([other.recvKey]);
  s.batch.ack();
  const next = await s.next();
  check("the turn of another message does not make the session forget the first", s.acked.join() === "other" && next?.includes(GO_ON) === true && !holds(next, "task"), next);
}
{
  const session = session1();
  let meanwhile: (() => void) | undefined;
  const s = seat(async function* () {
    meanwhile?.();
    meanwhile = undefined;
    yield* session.said();
  });
  s.dm("task");
  session.add("user", (await s.next())!);
  s.batch.abandon();
  s.dm("second");
  // While the session is read, another prompt carries both, and its turn fails too.
  meanwhile = () => {
    const items = s.agent.peekInbox("automatic");
    s.batch.surface(items.map((item) => item.recvKey));
    session.add("user", formatUnheld(items, new Set())!);
    s.batch.abandon();
  };
  session.reads.n = 0;
  const next = await s.next();
  s.batch.abandon();
  const later = await s.next();
  check("a message whose turn failed while the session was read waits for the next look", next?.includes(GO_ON) === true && !holds(next, "second"), next);
  check("which finds it", later?.includes("2 messages it was about are already in this conversation") === true && !holds(later, "second") && session.reads.n === 2, later);
}
{
  const session = session1(), s = seat(session.said);
  s.arrive("", "dm", "nameless");
  await s.next();
  s.batch.abandon();
  session.reads.refuse = true;
  const next = await s.next();
  check("a message without an id cannot be found in the session, so it is sent again without a look", holds(next, "nameless") && session.reads.n === 0, next);
}
{
  const messages: OpenCode2Message[] = [], asked: (string | undefined)[] = [];
  let stuck: string[] = [];
  const page = async (next: string | undefined): Promise<OpenCode2MessagePage> => {
    asked.push(next);
    const from = Number(next ?? 0), to = from + 20;
    return { data: messages.slice(from, to), cursor: { next: stuck.length ? stuck[asked.length % stuck.length]! : to < messages.length ? String(to) : null } };
  };
  const s = seat(() => userTexts2(page));
  const add = (type: string, text: string): void => { messages.unshift({ id: `m${messages.length}`, type, text, time: { created: 1 } }); };
  s.dm("task");
  add("user", (await s.next())!);
  for (let i = 0; i < 45; i++) add(i % 2 ? "user" : "idle", `the owner's words ${i}`);
  s.batch.abandon();
  const next = await s.next();
  check("a 2.x session is read page by page, newest first, until the message is found", next?.includes(GO_ON) === true && !holds(next, "task") && asked.join() === ",20,40", asked);
  messages.length = 0;
  for (const [pages, limit] of [[["0"], 2], [["0", "20"], 3]] as const) {
    s.batch.abandon();
    asked.length = 0;
    stuck = [...pages];
    const repeated = await s.next();
    check(`a server that lists the same ${pages.length} page(s) again is not asked without end`, repeated === undefined && asked.length === limit, asked);
  }
}
finish();
process.exit(process.exitCode ?? 0);
